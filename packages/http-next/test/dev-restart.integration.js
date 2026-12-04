import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { http, httpListener } from '@ainess/http'
import { httpNext } from '@ainess/http-next'
import { Context } from '@deepseek-ai/cordis'
import { copyInstallation } from '../../runtime/test/copy-installation.js'
import { dir, dev } from './fixtures/next.js'

const host = '127.0.0.1'
const repeatedProject = /Next\.js project .* already has an initialization in this process/

/** @param {import('node:test').TestContext} t */
async function createHttpApp(t) {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  return app
}

/** @param {Context} app */
function listeningPort(app) {
  const address = app.http.address()
  assert.ok(address)
  return address.port
}

/** @param {number} port */
async function readNextOrigin(port) {
  const response = await fetch(`http://${host}:${port}/api/request-origin`, {
    redirect: 'manual', signal: AbortSignal.timeout(10_000),
  })
  assert.equal(response.status, 307)
  return (await response.json()).origin
}

/**
 * @param {import('node:test').TestContext} t
 * @param {number} port
 * @param {NodeJS.ProcessEnv} [env]
 */
async function startNext(t, port, env = process.env) {
  const child = fork(new URL('./fixtures/dev-server.js', import.meta.url), [String(port)], { silent: true, env })
  const closed = once(child, 'close')
  let errors = ''
  child.stdout?.resume()
  child.stderr?.setEncoding('utf8').on('data', (part) => { errors += part })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  })

  const [address] = await Promise.race([
    once(child, 'message'),
    closed.then(([code]) => assert.fail(`Next exited before listening (${code}): ${errors}`)),
  ])
  assert.equal(typeof address, 'number')
  return {
    port: Number(address),
    async stop() {
      child.kill('SIGTERM')
      assert.deepEqual(await closed, [0, null], errors)
    },
  }
}

test('Next dev restarts in a fresh process on the same port', { skip: !dev, timeout: 90_000 }, async (t) => {
  const first = await startNext(t, 0)
  const origin = `http://127.0.0.1:${first.port}`
  const page = await fetch(origin)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Next server component/)
  await first.stop()
  await assert.rejects(fetch(origin), TypeError)

  const second = await startNext(t, first.port)
  assert.equal(second.port, first.port)
  assert.deepEqual(await (await fetch(`${origin}/-/health`)).json(), { ok: true })
  const flight = await fetch(origin, { headers: { rsc: '1' } })
  assert.equal(flight.status, 200)
  assert.match(flight.headers.get('content-type') ?? '', /^text\/x-component/)
  assert.match(await flight.text(), /Next server component/)
  await second.stop()
  await assert.rejects(fetch(origin), TypeError)
})

test('Next production rejects reinitializing the same project after stopping', { skip: dev, timeout: 45_000 }, async t => {
  const reservation = await createHttpApp(t)
  const occupied = await reservation.plugin(httpListener, { host, port: 0 }).await()
  const port = listeningPort(reservation)
  const app = await createHttpApp(t)
  const proxy = httpNext({ dir, dev, apiPrefix: '/-', publicOrigin: 'https://pages.example.test' })
  const prepare = httpNext({ dir, dev, apiPrefix: '/-' })
  const failed = app.plugin(httpListener, { host, port, prepare: proxy })
  await assert.rejects(failed.await(), { code: 'EADDRINUSE' })
  await failed.dispose()
  await occupied.dispose()

  const first = await app.plugin(httpListener, { host, port, prepare }).await()
  assert.equal(await readNextOrigin(port), `http://localhost:${port}`)
  await first.dispose()

  const repeated = app.plugin(httpListener, {
    host, port: 0, prepare: httpNext({ dir: dir + 'app/..', dev, apiPrefix: '/-' }),
  })
  await assert.rejects(repeated.await().then(async () => {
    const newPort = listeningPort(app)
    assert.fail(`Repeated startup bound port ${newPort} and returned origin ${await readNextOrigin(newPort)}`)
  }), repeatedProject)
  assert.equal(app.http.address(), null)

  const fresh = await startNext(t, port)
  assert.equal(fresh.port, port)
  assert.equal(await readNextOrigin(port), `http://localhost:${port}`)
  await fresh.stop()
})

test('a pending Next project blocks a duplicate installation while other projects can start', {
  skip: dev, timeout: 45_000,
}, async t => {
  const primary = await createHttpApp(t)
  const duplicate = await createHttpApp(t)
  const other = await createHttpApp(t)
  const temporary = await mkdtemp(join(tmpdir(), 'ainess-next-projects-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const primaryDir = join(temporary, 'primary')
  const otherDir = join(temporary, 'other')
  await Promise.all([symlink(dir, primaryDir, 'junction'), symlink(dir, otherDir, 'junction')])
  const copy = await copyInstallation(t, new URL('../', import.meta.url))
  /** @type {typeof import('@ainess/http-next')} */
  const installed = await import(new URL('index.js', copy).href)
  assert.notEqual(installed.httpNext, httpNext)

  const events = new EventEmitter()
  const preparing = once(events, 'preparing')
  const resume = once(events, 'resume')
  const prepare = httpNext({ dir: primaryDir, dev, apiPrefix: '/-' })
  const starting = primary.plugin(httpListener, {
    host, port: 0,
    prepare(server, handle, signal, bind) {
      assert.ok(bind)
      return prepare(server, handle, signal, async () => {
        events.emit('preparing')
        await resume
        return bind()
      })
    },
  })
  try {
    await Promise.race([preparing, starting.await().then(() => assert.fail('Next skipped the binding gate'))])
    const repeated = duplicate.plugin(httpListener, {
      host, port: 0, prepare: installed.httpNext({ dir: primaryDir, dev, apiPrefix: '/-' }),
    })
    await assert.rejects(repeated.await(), repeatedProject)
    assert.equal(duplicate.http.address(), null)
    await repeated.dispose()
    await other.plugin(httpListener, {
      host, port: 0, prepare: httpNext({ dir: otherDir, dev, apiPrefix: '/-' }),
    }).await()
  } finally {
    events.emit('resume')
  }

  await starting.await()
  const probe = await duplicate.plugin(httpListener, { host, port: 0 }).await()
  const duplicatePort = listeningPort(duplicate)
  await probe.dispose()
  const repeated = duplicate.plugin(httpListener, { host, port: duplicatePort, prepare })
  await assert.rejects(repeated.await(), repeatedProject)
  await repeated.dispose()
  await duplicate.plugin(httpListener, { host, port: duplicatePort }).await()
  assert.equal(listeningPort(duplicate), duplicatePort)
  const port = listeningPort(primary)
  const otherPort = listeningPort(other)
  assert.equal(await readNextOrigin(port), `http://localhost:${port}`)
  assert.equal(await readNextOrigin(otherPort), `http://localhost:${otherPort}`)
})

test('Next releases a failed preparation and retains a completed one after listener cancellation', {
  skip: dev, timeout: 45_000,
}, async t => {
  const app = await createHttpApp(t)
  const project = await mkdtemp(join(tmpdir(), 'ainess-next-prepare-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  await writeFile(join(project, 'next.config.mjs'), "export default { distDir: 'dist' }\n")
  const prepare = httpNext({ dir: project, dev, apiPrefix: '/-' })
  const failed = app.plugin(httpListener, { host, port: 0, prepare })
  await assert.rejects(failed.await(), /Could not find a production build/)
  await failed.dispose()
  await symlink(join(dir, 'dist'), join(project, 'dist'), 'junction')

  const events = new EventEmitter()
  const prepared = once(events, 'prepared')
  const resume = once(events, 'resume')
  const disposed = once(events, 'disposed')
  const starting = app.plugin(httpListener, {
    host, port: 0,
    async prepare(...args) {
      const result = await prepare(...args)
      events.emit('prepared')
      await resume
      return {
        ...result,
        async dispose() {
          await result.dispose?.()
          events.emit('disposed')
        },
      }
    },
  })
  try {
    await Promise.race([prepared, starting.await().then(() => assert.fail('Next skipped the preparation gate'))])
    await starting.dispose()
    assert.equal(app.http.address(), null)
  } finally {
    events.emit('resume')
  }
  await disposed
  const repeated = app.plugin(httpListener, { host, port: 0, prepare })
  await assert.rejects(repeated.await(), repeatedProject)
})

for (const assetPrefix of ['', 'http://example.test/static-assets/']) {
  test(`Next HMR follows ${assetPrefix ? 'the configured asset prefix' : 'the configured base path'}`, {
    skip: !dev, timeout: 45_000,
  }, async (t) => {
    const basePath = '/site'
    const app = await startNext(t, 0, {
      ...process.env,
      AINESS_TEST_NEXT_BASE_PATH: basePath,
      AINESS_TEST_NEXT_ASSET_PREFIX: assetPrefix,
    })
    const origin = `http://127.0.0.1:${app.port}`
    const page = await fetch(origin + basePath)
    assert.equal(page.status, 200)
    await page.text()
    const prefix = assetPrefix ? '/static-assets' : basePath
    const socket = new WebSocket(`ws://127.0.0.1:${app.port}${prefix}/_next/hmr?id=prefix-test`)
    t.after(() => socket.close())
    await once(socket, 'open', { signal: AbortSignal.timeout(10_000) })
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(10_000) })
    await Promise.all([app.stop(), closed])
  })
}
