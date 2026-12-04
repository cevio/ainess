import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { defineController, http, httpListener } from '@ainess/http'
import { Context } from '@deepseek-ai/cordis'
import { RSC_FLIGHT_RUNTIME } from '@ainess/rsc/manifest'
import { mountRscHost, mountRscHostRenderer } from '../dist/index.js'

/** @param {import('node:test').TestContext} t */
async function build(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-host-route-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const source = 'export const render = 1\n'
  await writeFile(join(directory, 'rsc-manifest.json'), JSON.stringify({
    version: 1, moduleId: 'articles', buildId: 'v1', runtime: RSC_FLIGHT_RUNTIME, entries: ['view'],
    targets: { server: 'server.mjs' },
    files: [{ path: 'server.mjs', size: Buffer.byteLength(source), sha256: createHash('sha256').update(source).digest('hex') }],
  }))
  await writeFile(join(directory, 'server.mjs'), source)
  return {
    directory,
    renderer: { async render() { throw new Error('Unexpected render') } },
  }
}

/** @param {string} [conflict] */
function router(conflict) {
  const registered = new Set()
  /** @type {string[]} */
  const disposed = []
  /** @type {Pick<import('@ainess/http').HttpService,'route'>} */
  const http = {
    route(method, path) {
      if (path === conflict) throw new Error('Route already registered: ' + path)
      const key = `${method} ${path}`
      registered.add(key)
      const stop = () => { disposed.push(key); registered.delete(key) }
      return Object.assign(stop, { [Symbol.dispose]: stop })
    },
  }
  return { http, registered, disposed }
}

const page = { path: '/', clientEntry: '/app.mjs', resolve: () => ({ slots: [] }) }

test('a Controller owns its GET and hands HTML or Flight to the mounted renderer', async t => {
  const fixture = await build(t)
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const mounted = await mountRscHostRenderer(app.http, {
    builds: [{ ...fixture, renderer: { async render({ input }) {
      return {
        flight: (async function* () { yield Buffer.from(`0:${JSON.stringify(input)}\n`) })(),
        async close() {},
      }
    } } }],
    assetsPath: '/assets',
  })
  t.after(() => mounted.close())
  const view = { path: '/articles/:id', clientEntry: '/app.mjs' }
  app.http.route('GET', view.path, defineController((request, { params }) => mounted.renderPage(request, {
    title: 'Article',
    slots: [{
      target: { moduleId: 'articles', buildId: 'v1', entryId: 'view' }, input: `Article ${params.id}`, context: null,
    }],
  }, view)))
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const url = `http://127.0.0.1:${address.port}/articles/42`
  const document = await fetch(url)
  assert.equal(document.status, 200)
  assert.match(document.headers.get('content-type') ?? '', /text\/html/)
  assert.match(await document.text(), /Article 42/)
  const media = 'application/vnd.ainess.rsc-navigation.v1'
  const navigation = await fetch(url, { headers: { Accept: media } })
  assert.equal(navigation.status, 200)
  assert.equal(navigation.headers.get('content-type')?.split(';')[0], media)
  assert.equal(navigation.headers.get('cache-control'), 'no-store')
  const flight = Buffer.from(await navigation.arrayBuffer()).toString()
  assert.match(flight, /"page":"\/articles\/:id"/)
  assert.match(flight, /Article 42/)
  await mounted.close()
  assert.equal((await fetch(url)).status, 404)
})

test('the Controller renderer rolls back a failed resource mount and owns no page routes', async t => {
  const fixture = await build(t)
  const { http, registered, disposed } = router('/actions')
  await assert.rejects(mountRscHostRenderer(http, {
    builds: [fixture], assetsPath: '/assets', action: { path: '/actions', authorize: () => null },
  }), /Route already registered: \/actions/)
  assert.equal(registered.size, 0)
  assert.deepEqual(disposed, ['HEAD /assets/*', 'GET /assets/*'])
  const host = await mountRscHostRenderer(http, { builds: [fixture], assetsPath: '/assets' })
  assert.deepEqual([...registered], ['GET /assets/*', 'HEAD /assets/*'])
  await Promise.all([host.close(), host.close()])
  assert.equal(registered.size, 0)
})

test('the Controller captures the checked slot target before its response stream starts', async t => {
  const fixture = await build(t)
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const mounted = await mountRscHostRenderer(app.http, {
    builds: [{ ...fixture, renderer: { async render({ target }) {
      return {
        flight: (async function* () { yield Buffer.from(`0:${JSON.stringify(target.entryId)}\n`) })(),
        async close() {},
      }
    } } }],
    assetsPath: '/assets',
  })
  t.after(() => mounted.close())
  app.http.route('GET', '/', defineController(async request => {
    const target = { moduleId: 'articles', buildId: 'v1', entryId: 'view' }
    await mounted.renderPage(request, { slots: [{ target, input: null, context: null }] }, page)
    target.entryId = 'missing'
  }))
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const document = await fetch(`http://127.0.0.1:${address.port}/`)
  assert.equal(document.status, 200)
  assert.match(await document.text(), />view</)
})

for (const { accept, shutdown } of [
  { accept: 'application/vnd.ainess.rsc-navigation.v1', shutdown: false },
  { accept: 'application/vnd.ainess.rsc-navigation.v1', shutdown: true },
  { accept: 'text/html', shutdown: true },
]) {
  const responseType = accept === 'text/html' ? 'HTML' : 'navigation'
  const cause = shutdown ? 'Host shutdown' : 'client disconnect'
  test(`${cause} quietly closes a Controller ${responseType} stream and releases its Flight`, {
    timeout: 5_000,
  }, async t => {
    const fixture = await build(t)
    /** @type {(signal: AbortSignal) => void} */
    let recordClose = () => {}
    /** @type {Promise<AbortSignal>} */
    const closed = new Promise(resolve => { recordClose = resolve })
    const app = new Context()
    /** @type {Error[]} */
    const errors = []
    t.after(() => app.fiber.dispose())
    await app.plugin(http).await()
    const mounted = await mountRscHostRenderer(app.http, {
      builds: [{ ...fixture, renderer: { async render({ signal }) {
        assert.ok(signal)
        const lifetime = signal
        async function* flight() {
          yield Buffer.from('0:"first"\n')
          if (!lifetime.aborted) await once(lifetime, 'abort')
        }
        return { flight: flight(), async close() { recordClose(signal) } }
      } } }],
      assetsPath: '/assets',
    })
    t.after(() => mounted.close())
    app.http.route('GET', '/', defineController(request => {
      request.app.on('error', error => errors.push(error))
      return mounted.renderPage(request, {
        slots: [{ target: { moduleId: 'articles', buildId: 'v1', entryId: 'view' }, input: null, context: null }],
      }, page)
    }))
    await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
    const address = app.http.address()
    assert.ok(address)
    const { body } = await fetch(`http://127.0.0.1:${address.port}/`, { headers: { Accept: accept } })
    assert.ok(body)
    const reader = body.getReader()
    let received = ''
    while (!received.includes('first')) {
      const part = await reader.read()
      assert.equal(part.done, false)
      received += Buffer.from(part.value).toString()
    }
    if (shutdown) {
      await mounted.close()
      await assert.rejects(reader.read())
    } else {
      await reader.cancel()
    }
    assert.equal((await closed).aborted, true)
    await app.fiber.dispose()
    assert.deepEqual(errors, [])
  })
}

test('closing the Host ends a page request while its resolver is pending', { timeout: 5_000 }, async t => {
  const fixture = await build(t)
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  let markEntered = (/** @type {AbortSignal} */ _signal) => {}
  let resume = () => {}
  /** @type {Promise<AbortSignal>} */
  const entered = new Promise(resolve => { markEntered = resolve })
  const pending = new Promise(resolve => { resume = () => resolve(undefined) })
  const host = await mountRscHost(app.http, {
    builds: [fixture], assetsPath: '/assets',
    pages: [{ ...page, async resolve(_request, signal) {
      markEntered(signal)
      await pending
      return { slots: [] }
    } }],
  })
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const response = fetch(`http://127.0.0.1:${address.port}/`).then(async response => {
    await response.text()
    return response.status
  })
  try {
    const signal = await entered
    await host.close()
    assert.equal(signal.aborted, true)
    assert.equal(await Promise.race([response, delay(500, 'pending', { ref: false })]), 404)
  } finally {
    resume()
    await host.close()
    await response
  }
})

test('a page resolver failure reaches HTTP middleware even if the response was destroyed', async t => {
  const fixture = await build(t)
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  let record = (/** @type {unknown} */ _error) => {}
  const observed = new Promise(resolve => { record = resolve })
  app.http.use(async (_request, next) => {
    try {
      await next()
      record(undefined)
    } catch (error) {
      record(error)
    }
  })
  const failure = new Error('page resolution failed')
  const host = await mountRscHost(app.http, {
    builds: [fixture], assetsPath: '/assets',
    pages: [{ ...page, resolve(request) {
      request.res.destroy()
      throw failure
    } }],
  })
  t.after(() => host.close())
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  await assert.rejects(fetch(`http://127.0.0.1:${address.port}/`))
  assert.equal(await observed, failure)
})

test('one negotiated request renders only the requested slot from the server-resolved page', async t => {
  const fixture = await build(t)
  /** @type {unknown[]} */
  const seen = []
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const mounted = await mountRscHost(app.http, {
    builds: [{ ...fixture, renderer: { async render(request) {
      seen.push(request.input)
      return { flight: (async function* () { yield Buffer.from('0:"OK"\n') })(), async close() {} }
    } } }],
    assetsPath: '/assets', pages: [{ ...page, resolve: request => ({
      slots: ['first', 'second'].map(input => ({
        target: {
          moduleId: 'articles', buildId: request.query.missing === 'build' ? 'invalid' : 'v1',
          entryId: request.query.missing === 'entry' ? 'invalid' : 'view',
        },
        input, context: null,
      })),
    }) }],
  })
  t.after(() => mounted.close())
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const url = `http://127.0.0.1:${address.port}/`
  const media = 'application/vnd.ainess.rsc-navigation.v1'
  /** @param {string} slot */
  const requestSlot = (slot, query = '') => fetch(url + query, { headers: { Accept: media, 'x-ainess-rsc-slot': slot } })
  const response = await requestSlot('1')
  assert.equal(response.headers.get('content-type')?.split(';')[0], media)
  assert.match(response.headers.get('vary') ?? '', /accept/i)
  assert.match(response.headers.get('vary') ?? '', /x-ainess-rsc-slot/i)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.ok((await response.arrayBuffer()).byteLength)
  assert.deepEqual(seen, ['second'])
  assert.equal((await requestSlot('2')).status, 404)
  assert.equal((await requestSlot('-1')).status, 400)
  assert.equal((await requestSlot('0', '?missing=build')).status, 404)
  assert.equal((await requestSlot('0', '?missing=entry')).status, 404)
  assert.deepEqual(seen, ['second'])
})

test('mount publishes a page and versioned assets and their routes can be disposed twice', async t => {
  const { http, registered, disposed } = router()
  const host = await mountRscHost(http, { builds: [await build(t)], assetsPath: '/assets', pages: [page] })
  assert.deepEqual([...registered], ['GET /assets/*', 'HEAD /assets/*', 'GET /'])
  await Promise.all([host.close(), host.close()])
  assert.equal(registered.size, 0)
  assert.equal(disposed.length, 3)
})

test('mount rolls back this attempt when registering a route fails', async t => {
  const { http, registered } = router('/conflict')
  await assert.rejects(mountRscHost(http, {
    builds: [await build(t)], assetsPath: '/assets', pages: [page, { ...page, path: '/conflict' }],
  }), /Route already registered: \/conflict/)
  assert.equal(registered.size, 0)
})

test('mount cancellation and invalid configurations do not leave any routes installed', async t => {
  const { http, registered } = router()
  const options = { builds: [await build(t)], assetsPath: '/assets', pages: [page] }
  const reason = new Error('mount cancelled')
  await assert.rejects(mountRscHost(http, { ...options, signal: AbortSignal.abort(reason) }), error => error === reason)
  for (const bad of [
    { ...options, pages: [] },
    { ...options, maxInlineFlightBytes: 0 },
    { ...options, maxDeferredScriptBytes: -1 },
    { ...options, pages: [{ ...page, clientEntry: 'javascript:alert(1)' }] },
    { ...options, pages: [page, page] },
    { ...options, action: { path: '/mutate/:version', authorize: () => null } },
  ]) {
    await assert.rejects(mountRscHost(http, bad), TypeError)
    assert.equal(registered.size, 0)
  }
})
