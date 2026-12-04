import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { http, httpListener } from '@ainess/http'
import { RscFunctionError } from '@ainess/rsc'
import { isVerifiedRscArtifact, openRscArtifact } from '@ainess/rsc/artifact'
import { RSC_FLIGHT_RUNTIME, RSC_MANIFEST } from '@ainess/rsc/manifest'
import { mountRscHostRenderer } from '@ainess/rsc-host'
import { Context } from '@deepseek-ai/cordis'
import { prepareRscHostBuilds } from '../dist/builds.js'

const prefix = '/_host/assets'
const encodedStyle = 'browser/style%20%2B%20%23%25.css'
const stylePath = 'browser/style + #%.css'

/**
 * @param {import('node:test').TestContext} t
 * @param {string} buildId
 * @param {{interactive?: boolean; format?: string; styles?: string[]}} [options]
 */
async function artifact(t, buildId, { interactive = true, format = RSC_FLIGHT_RUNTIME.format, styles } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-host-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  /** @type {[string, string, true?][]} */
  const files = [['server.mjs', 'throw new Error("server runtime should only load in its provider")']]
  if (interactive) files.push(
    ['ssr/index.mjs', `export const clientModules = { card: () => ({ label: ${JSON.stringify(buildId)} }) }`],
    ['browser/index.mjs', `export const label = ${JSON.stringify(buildId)}`, true],
    [stylePath, `/* ${buildId} */`, true],
  )
  if (styles) files.push(['browser/theme', 'body { color: purple }', true])
  const listed = await Promise.all(files.map(async ([path, source, isPublic]) => {
    const file = join(directory, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, source)
    return {
      path,
      size: Buffer.byteLength(source),
      sha256: createHash('sha256').update(source).digest('hex'),
      ...(isPublic && { public: isPublic }),
    }
  }))
  await writeFile(join(directory, RSC_MANIFEST), JSON.stringify({
    version: 1, moduleId: 'catalog', buildId, runtime: { ...RSC_FLIGHT_RUNTIME, format },
    entries: ['list'], ...(interactive && { functions: ['save'] }),
    targets: { server: 'server.mjs', ...(interactive && { ssr: 'ssr/index.mjs', browser: 'browser/index.mjs' }) },
    files: listed, styles,
  }))

  /** @type {import('@ainess/rsc').RscRenderRequest[]} */
  const renders = []
  /** @type {import('@ainess/rsc').RscFunctionRequest[]} */
  const invokes = []
  /** @type {import('@ainess/rsc').RscRenderer} */
  const renderer = {
    async render(request) {
      renders.push(request)
      return result(buildId)
    },
  }
  /** @type {import('@ainess/rsc').RscFunctionInvoker} */
  const functions = {
    async invoke(request) {
      invokes.push(request)
      return result(buildId)
    },
  }
  return { directory, renderer, functions, renders, invokes }
}

test('closing the Host quietly releases a paused action response before its client disconnects', {
  timeout: 8_000,
}, async t => {
  const build = await artifact(t, 'first')
  const app = new Context()
  const callers = [new AbortController(), new AbortController()]
  /** @type {{ signal?: AbortSignal, closes: number, closed: Promise<void> }[]} */
  const calls = []
  /** @type {Error[]} */
  const errors = []
  class ActionOptions {
    path = '/actions'
    authorize() { return null }
    get maxRequestBytes() { return 2 }
  }
  await app.plugin(http).await()
  const host = await mountRscHostRenderer(app.http, {
    assetsPath: prefix,
    builds: [{ ...build, functions: {
      async invoke({ signal }) {
        let resume = () => {}
        const streaming = new Promise(resolve => { resume = () => resolve(undefined) })
        let finish = () => {}
        /** @type {Promise<void>} */
        const closed = new Promise(resolve => { finish = () => resolve(undefined) })
        const call = { signal, closes: 0, closed }
        calls.push(call)
        return {
          flight: (async function* () {
            yield Buffer.from('0:"accepted"\n')
            await streaming
          })(),
          async close() {
            call.closes++
            resume()
            finish()
          },
        }
      },
    } }],
    action: new ActionOptions(),
  })
  t.after(async () => {
    for (const caller of callers) caller.abort()
    await host.close()
    await app.fiber.dispose()
  })
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const url = `http://127.0.0.1:${address.port}/actions`
  const headers = { 'X-Ainess-Rsc-Function': 'catalog/first/save' }
  const oversized = await fetch(url, { method: 'POST', headers, body: '[0]' })
  assert.equal(oversized.status, 413)
  await oversized.text()
  app.http.use(async (request, next) => {
    request.app.once('error', error => errors.push(error))
    await next()
  })
  /** @type {Promise<void>[]} */
  const pending = []
  for (const { signal } of callers) {
    /** @type {Response} */
    const response = await fetch(url, { method: 'POST', headers, body: '[]', signal })
    assert.equal(response.status, 200)
    assert.ok(response.body)
    const reader = response.body.getReader()
    const first = await reader.read()
    assert.ok(first.value)
    assert.equal(Buffer.from(first.value).toString(), '0:"accepted"\n')
    pending.push(assert.rejects(reader.read()).finally(() => reader.releaseLock()))
  }

  callers[0].abort()
  await Promise.all([pending[0], calls[0].closed])
  assert.deepEqual(calls.map(call => call.signal?.aborted), [true, false])
  assert.deepEqual(calls.map(call => call.closes), [1, 0])

  await host.close()
  const settled = Promise.all([pending[1], calls[1].closed]).then(() => true)
  assert.equal(await Promise.race([settled, delay(1_000, false, { ref: false })]), true)
  assert.equal(callers[1].signal.aborted, false)
  assert.deepEqual(calls.map(call => call.signal?.aborted), [true, true])
  assert.deepEqual(calls.map(call => call.closes), [1, 1])
  await app.fiber.dispose()
  assert.deepEqual(errors, [])
})

for (const stage of ['authorization', 'opening', 'first byte']) {
  test(`closing the Host ends an action waiting for its ${stage}`, { timeout: 5_000 }, async t => {
    const build = await artifact(t, 'first')
    const app = new Context()
    const caller = new AbortController()
    let markEntered = () => {}
    let resume = () => {}
    let markClosed = () => {}
    const entered = new Promise(resolve => { markEntered = () => resolve(undefined) })
    const opening = new Promise(resolve => { resume = () => resolve(undefined) })
    const closed = new Promise(resolve => { markClosed = () => resolve(undefined) })
    /** @type {AbortSignal | undefined} */
    let providerSignal
    let invokes = 0
    let closes = 0
    await app.plugin(http).await()
    const host = await mountRscHostRenderer(app.http, {
      assetsPath: prefix,
      builds: [{ ...build, functions: {
        async invoke({ body, signal }) {
          invokes++
          for await (const _chunk of body) { /* Complete the ordinary request body before waiting. */ }
          providerSignal = signal
          if (stage === 'opening') {
            markEntered()
            await opening
          }
          return {
            flight: (async function* () {
              if (stage === 'first byte') {
                markEntered()
                await opening
              }
              yield Buffer.from('0:"saved"\n')
            })(),
            async close() {
              closes++
              markClosed()
            },
          }
        },
      } }],
      action: { path: '/actions', async authorize() {
        if (stage === 'authorization') {
          markEntered()
          await opening
        }
        return null
      } },
    })
    t.after(async () => {
      resume()
      caller.abort()
      await host.close()
      await app.fiber.dispose()
    })
    await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
    const address = app.http.address()
    assert.ok(address)
    const response = fetch(`http://127.0.0.1:${address.port}/actions`, {
      method: 'POST', body: '[]', headers: { 'X-Ainess-Rsc-Function': 'catalog/first/save' }, signal: caller.signal,
    }).then(async response => {
      await response.text()
      return response.status
    }, error => error)
    await entered
    await host.close()
    const outcome = await Promise.race([response, delay(500, 'pending', { ref: false })])
    assert.equal(providerSignal?.aborted, stage === 'authorization' ? undefined : true)
    assert.equal(caller.signal.aborted, false)
    assert.equal(outcome, 404)
    assert.equal(closes, stage === 'first byte' ? 1 : 0)
    resume()
    if (stage === 'authorization') {
      await opening
      assert.equal(invokes, 0)
    } else {
      await closed
      assert.equal(closes, 1)
    }
  })
}

/** @param {string} label */
function result(label) {
  return {
    flight: (async function* () { yield Buffer.from(label) })(),
    async close() {},
  }
}

test('selects the exact registered build, function and SSR module for each version', async t => {
  const first = await artifact(t, 'first', { styles: [stylePath] })
  const second = await artifact(t, 'second')
  const builds = await prepareRscHostBuilds([first, second], prefix)
  const target = { moduleId: 'catalog', buildId: 'first', entryId: 'list' }
  const action = { moduleId: 'catalog', buildId: 'second', functionId: 'save' }
  const functionRequest = { target: action, body: result('[]').flight, contentType: 'text/plain', context: null }

  assert.equal(builds.lookup(target)?.renderer, first.renderer)
  assert.equal(builds.lookup({ ...target, buildId: 'stale' }), undefined)
  assert.equal(await text((await builds.invoke(functionRequest)).flight), 'second')
  assert.deepEqual(second.invokes, [functionRequest])
  assert.deepEqual(await builds.loadClientModule('catalog/first/card'), { label: 'first' })
  assert.deepEqual(await builds.loadClientModule('catalog/second/card'), { label: 'second' })
  assert.deepEqual(builds.lookup(target)?.browser, {
    moduleId: 'catalog', buildId: 'first', url: `${prefix}/catalog/first/browser/index.mjs`,
  })
  assert.deepEqual(builds.lookup(target)?.styles, [`${prefix}/catalog/first/${encodedStyle}`])

  await assert.rejects(builds.invoke({ ...functionRequest, target: { ...action, functionId: 'constructor' } }),
    { code: 'FUNCTION_NOT_FOUND' })
  await assert.rejects(builds.invoke({ ...functionRequest, target: { ...action, buildId: 'stale' } }),
    { code: 'BUILD_MISMATCH' })
  assert.equal(second.invokes.length, 1)
})

test('requires a verified compatible artifact and rejects duplicate registered identities', async t => {
  const first = await artifact(t, 'first')
  const duplicate = await artifact(t, 'first')
  const incompatible = await artifact(t, 'incompatible', { format: 'unspecified' })
  await assert.rejects(prepareRscHostBuilds([first, duplicate], prefix), /duplicate.*catalog\/first/i)
  await assert.rejects(prepareRscHostBuilds([incompatible], prefix), /incompatible RSC runtime format/i)
  for (const path of ['/', '//outside.example', '/assets/', '/assets/:id', '/nested/../assets', '/assets?x=y']) {
    await assert.rejects(prepareRscHostBuilds([first], path), /asset.*path/i)
  }
  const reason = new Error('cancelled preparation')
  await assert.rejects(prepareRscHostBuilds([first], prefix, AbortSignal.abort(reason)), error => error === reason)
  await rm(join(first.directory, 'server.mjs'))
  await assert.rejects(prepareRscHostBuilds([first], prefix), /missing.*server\.mjs/)
})

test('a local preverified artifact is reused and bound to its deployment directory', async t => {
  const first = await artifact(t, 'first')
  const second = await artifact(t, 'second')
  const verified = await openRscArtifact(first.directory)
  const registered = { ...first, directory: verified.root, artifact: verified }
  const builds = await prepareRscHostBuilds([registered], prefix)
  assert.equal(builds.lookup({ moduleId: 'catalog', buildId: 'first' })?.manifest, verified.manifest)
  const copy = { ...registered, artifact: { ...verified } }
  const rechecked = await prepareRscHostBuilds([copy], prefix)
  const manifest = rechecked.lookup({ moduleId: 'catalog', buildId: 'first' })?.manifest
  assert.deepEqual(manifest, verified.manifest)
  assert.notEqual(manifest, verified.manifest)
  await assert.rejects(prepareRscHostBuilds([{ ...copy, directory: join(second.directory, 'missing') }], prefix),
    { code: 'ENOENT' })
  await assert.rejects(prepareRscHostBuilds([{ ...registered, directory: second.directory }], prefix), /directory.*match/)
})

/** @param {import('node:test').TestContext} t */
async function copyRscInstallation(t) {
  const root = await mkdtemp(join(tmpdir(), 'ainess-rsc-installation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const packageDirectory = join(root, 'node_modules', '@ainess', 'rsc')
  await mkdir(packageDirectory, { recursive: true })
  const original = new URL('../', import.meta.resolve('@ainess/rsc/artifact'))
  await cp(new URL('package.json', original), join(packageDirectory, 'package.json'))
  const runtime = fileURLToPath(new URL('../', import.meta.resolve('@ainess/runtime')))
  await symlink(runtime, join(root, 'node_modules', '@ainess', 'runtime'), 'junction')
  const dist = join(packageDirectory, 'dist')
  await cp(new URL('dist/', original), dist, { recursive: true })
  return pathToFileURL(dist + '/')
}

test('the Host verifies its directory when a handle comes from another installation', async t => {
  const installation = await copyRscInstallation(t)
  const alternate = /** @type {typeof import('@ainess/rsc/artifact')} */ (
    await import(new URL('artifact.js', installation).href)
  )
  assert.notEqual(alternate.openRscArtifact, openRscArtifact)
  const first = await artifact(t, 'first')
  const second = await artifact(t, 'second')
  const foreign = await alternate.openRscArtifact(first.directory)
  assert.equal(alternate.isVerifiedRscArtifact(foreign), true)
  assert.equal(isVerifiedRscArtifact(foreign), false)

  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const host = await mountRscHostRenderer(app.http, {
    assetsPath: prefix,
    builds: [{ ...first, artifact: foreign }, { ...second, artifact: foreign }],
  })
  t.after(() => host.close())
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`
  for (const buildId of ['first', 'second']) {
    const response = await fetch(`${origin}${prefix}/catalog/${buildId}/${encodedStyle}`)
    assert.equal(response.status, 200)
    assert.equal(await response.text(), `/* ${buildId} */`)
  }
})

test('the Host maps function errors from another installation before sending Flight', async t => {
  const installation = await copyRscInstallation(t)
  const partner = /** @type {typeof import('@ainess/rsc')} */ (await import(new URL('index.js', installation).href))
  const verifier = /** @type {typeof import('@ainess/rsc/artifact')} */ (
    await import(new URL('artifact.js', installation).href)
  )
  assert.notEqual(partner.RscFunctionError, RscFunctionError)
  const build = await artifact(t, 'first')
  const verified = await verifier.openRscArtifact(build.directory)
  /** @type {Error} */
  let failure = new RscFunctionError('FUNCTION_NOT_FOUND', 'This item is no longer available')
  let firstRead = false
  let closes = 0
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const host = await mountRscHostRenderer(app.http, {
    assetsPath: prefix,
    builds: [{ ...build, artifact: verified, functions: {
      async invoke() {
        if (!firstRead) throw failure
        return { flight: (async function* () { throw failure })(), async close() { closes++ } }
      },
    } }],
    action: { path: '/actions', authorize: () => null },
  })
  t.after(() => host.close())
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const url = `http://127.0.0.1:${address.port}/actions`
  const cases = /** @type {const} */ ([
    [failure, 404],
    [new partner.RscFunctionError('FUNCTION_NOT_FOUND', 'This item is no longer available'), 404],
    [new partner.RscFunctionError('INVALID_ARGUMENTS', 'An item ID is required'), 400],
    [Object.assign(new Error('A different application failure'), { name: 'RscFunctionError', code: 'UNKNOWN' }), 500],
  ])
  for (const reading of [false, true]) {
    firstRead = reading
    for (const [error, status] of cases) {
      failure = error
      /** @type {Response} */
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'X-Ainess-Rsc-Function': 'catalog/first/save' },
        body: '["product-42"]',
      })
      assert.equal(response.status, status, `${error.message} (${reading ? 'read' : 'invoke'})`)
      await response.text()
    }
  }
  assert.equal(closes, cases.length)
})

test('supports render-only builds and keeps declared functions unavailable without a registered provider', async t => {
  const plain = await artifact(t, 'plain', { interactive: false })
  const interactive = await artifact(t, 'interactive')
  const renderOnly = { directory: interactive.directory, renderer: interactive.renderer }
  const builds = await prepareRscHostBuilds([plain, renderOnly], prefix)
  assert.equal(builds.lookup({ moduleId: 'catalog', buildId: 'plain' })?.browser, undefined)
  assert.deepEqual(builds.lookup({ moduleId: 'catalog', buildId: 'plain' })?.styles, [])
  await assert.rejects(builds.invoke({
    target: { moduleId: 'catalog', buildId: 'interactive', functionId: 'save' },
    body: result('[]').flight, contentType: 'text/plain', context: null,
  }), { code: 'FUNCTION_NOT_FOUND' })
  assert.equal(interactive.invokes.length, 0)
})

test('serves only public files from the exact immutable build through HTTP', async t => {
  const first = await artifact(t, 'first')
  const second = await artifact(t, 'second', { styles: ['browser/theme'] })
  const longId = 'revision-'.padEnd(128, 'a')
  const long = await artifact(t, longId, { styles: [] })
  const builds = await prepareRscHostBuilds([first, second, long], prefix)
  assert.deepEqual(builds.lookup({ moduleId: 'catalog', buildId: 'first' })?.styles, [])
  assert.deepEqual(builds.lookup({ moduleId: 'catalog', buildId: 'second' })?.styles,
    [`${prefix}/catalog/second/browser/theme`])
  assert.deepEqual(builds.lookup({ moduleId: 'catalog', buildId: longId })?.styles, [])
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const route = `${prefix}/*`
  app.http.route('GET', route, builds.assets)
  app.http.route('HEAD', route, builds.assets)
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`
  const stylesheet = `${origin}${prefix}/catalog/first/${encodedStyle}`

  const response = await fetch(stylesheet)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=31536000, immutable')
  assert.match(response.headers.get('Content-Type') ?? '', /^text\/css/)
  assert.equal(await response.text(), '/* first */')
  const head = await fetch(stylesheet, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('Content-Length'), String(Buffer.byteLength('/* first */')))
  assert.equal(await head.text(), '')
  const theme = await fetch(`${origin}${prefix}/catalog/second/browser/theme`)
  assert.match(theme.headers.get('Content-Type') ?? '', /^text\/css/)
  assert.equal(await theme.text(), 'body { color: purple }')
  assert.equal(await (await fetch(stylesheet.replace('/first/', '/second/'))).text(), '/* second */')
  assert.equal(await (await fetch(stylesheet.replace('/first/', `/${longId}/`))).text(), `/* ${longId} */`)
  for (const path of ['catalog/first/server.mjs', 'catalog/first/ssr/index.mjs', 'catalog/stale/browser/index.mjs',
    'catalog/first/browser/%2E%2E%2Fserver.mjs', 'catalog%2Ffirst/first/browser/index.mjs']) {
    const missing = await fetch(`${origin}${prefix}/${path}`)
    assert.equal(missing.status, 404, path)
    await missing.body?.cancel()
  }
})
