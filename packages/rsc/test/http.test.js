import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { http, httpListener } from '@ainess/http'
import { createRscRenderer } from '@ainess/rsc'
import { parseRscManifest } from '@ainess/rsc/manifest'
import { createRscAssetHandler, createRscFlightHandler } from '@ainess/rsc/http'

test('HTTP changes a route parameter into one render request and closes quietly on disconnect', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  /** @type {Error[]} */
  const errors = []
  const stopped = new AbortController()
  const manifest = { moduleId: 'catalog', buildId: 'first', entries: ['listing'] }
  const renderer = createRscRenderer({ manifest, async *render({ input, signal }) {
    signal.addEventListener('abort', () => stopped.abort(), { once: true })
    yield Buffer.from(String(input))
    await setTimeout(10_000, undefined, { signal })
  } })
  app.http.route('GET', '/catalog/:slug', createRscFlightHandler(renderer, ({ app, params }) => {
    app.on('error', error => errors.push(error))
    return {
      target: { moduleId: 'catalog', buildId: 'first', entryId: 'listing' },
      input: params.slug,
      context: null,
    }
  }))
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const request = new AbortController()
  t.after(() => request.abort())
  const response = await fetch(`http://127.0.0.1:${address.port}/catalog/summer`, { signal: request.signal })
  assert.match(response.headers.get('content-type') ?? '', /^text\/x-component/)
  const first = await response.body?.getReader().read()
  assert.equal(new TextDecoder().decode(first?.value), 'summer')
  request.abort()
  if (!stopped.signal.aborted) {
    await new Promise((resolve, reject) => {
      const deadline = AbortSignal.timeout(2_000)
      deadline.addEventListener('abort', () => reject(deadline.reason), { once: true })
      stopped.signal.addEventListener('abort', () => resolve(undefined), { once: true })
    })
  }
  await app.fiber.dispose()
  assert.deepEqual(errors, [])
})

test('HTTP stops waiting for a Flight renderer and closes its late stream', { timeout: 5_000 }, async t => {
  const app = new Context()
  const owner = new AbortController()
  let markEntered = () => {}
  let resume = () => {}
  let markClosed = () => {}
  const entered = new Promise(resolve => { markEntered = () => resolve(undefined) })
  const opening = new Promise(resolve => { resume = () => resolve(undefined) })
  const closed = new Promise(resolve => { markClosed = () => resolve(undefined) })
  let closes = 0
  await app.plugin(http).await()
  t.after(async () => {
    resume()
    await app.fiber.dispose()
  })
  app.http.route('GET', '/flight', createRscFlightHandler({
    async render() {
      markEntered()
      await opening
      return {
        flight: (async function* () { yield Buffer.from('0:"ready"\n') })(),
        async close() {
          closes++
          markClosed()
        },
      }
    },
  }, () => ({ target: { moduleId: 'catalog', buildId: 'one', entryId: 'item' },
    input: null, context: null, signal: owner.signal,
  })))
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const response = fetch(`http://127.0.0.1:${address.port}/flight`).then(async response => {
    await response.text()
    return response.status
  })
  await entered
  owner.abort()
  assert.equal(await Promise.race([response, setTimeout(500, 'pending', { ref: false })]), 404)
  assert.equal(closes, 0)
  resume()
  await closed
  assert.equal(closes, 1)
})

test('HTTP reports a Flight rendering failure even when the renderer cancels the request', async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const caller = new AbortController()
  const failure = new Error('renderer failed')
  app.http.route('GET', '/flight', createRscFlightHandler({
    render() {
      caller.abort(new Error('render cancelled'))
      throw failure
    },
  }, () => ({
    target: { moduleId: 'catalog', buildId: 'first', entryId: 'listing' },
    input: null, context: null, signal: caller.signal,
  })))
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const response = await fetch('http://127.0.0.1:' + address.port + '/flight')
  assert.equal(response.status, 500)
  await response.text()
})

test('HTTP serves only the manifest’s public files under an application-owned prefix', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-http-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const code = 'export const title = "Catalog"\n'
  const sha256 = createHash('sha256').update(code).digest('hex')
  await writeFile(join(directory, 'browser.js'), code)
  await writeFile(join(directory, 'server.js'), code)
  const manifest = parseRscManifest({
    version: 1,
    moduleId: 'catalog',
    buildId: 'first',
    runtime: { format: 'test', react: '19.3.1', reactDom: '19.3.1', flight: '19.3.1' },
    entries: ['listing'],
    targets: { server: 'server.js', browser: 'browser.js' },
    files: [
      { path: 'browser.js', size: Buffer.byteLength(code), sha256, public: true },
      { path: 'server.js', size: Buffer.byteLength(code), sha256 },
    ],
  })
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  app.http.route('GET', '/static/catalog/first/*', createRscAssetHandler(directory, manifest))
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const url = `http://127.0.0.1:${address.port}/static/catalog/first`
  const asset = await fetch(`${url}/browser.js`)
  assert.match(asset.headers.get('content-type') ?? '', /javascript/)
  assert.match(asset.headers.get('cache-control') ?? '', /immutable/)
  assert.equal(await asset.text(), code)
  const header = await fetch(`${url}/browser.js`, { method: 'HEAD' })
  assert.equal(header.headers.get('content-length'), String(Buffer.byteLength(code)))
  assert.equal(await header.text(), '')
  const server = await fetch(`${url}/server.js`)
  assert.equal(server.status, 404)
  await server.text()
})

test('an application signal quietly closes an HTTP Flight while the consumer is paused', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const lifetime = new AbortController()
  /** @type {Error[]} */
  const errors = []
  let finish = () => {}
  const closed = new Promise(resolve => { finish = () => resolve(undefined) })
  let closes = 0
  app.http.route('GET', '/flight', createRscFlightHandler({
    async render() {
      return {
        flight: (async function* () { yield Buffer.from('first'); await closed })(),
        async close() { closes++; finish() },
      }
    },
  }, ({ app }) => {
    app.on('error', error => errors.push(error))
    return {
      target: { moduleId: 'catalog', buildId: 'v1', entryId: 'page' }, input: null, context: null, signal: lifetime.signal,
    }
  }))
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const response = await fetch(`http://127.0.0.1:${address.port}/flight`)
  const reader = response.body?.getReader()
  assert.ok(reader)
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'first')
  try {
    lifetime.abort()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(closes, 1)
    await assert.rejects(reader.read())
  } finally {
    finish()
    await reader.cancel().catch(() => {})
  }
  await app.fiber.dispose()
  assert.deepEqual(errors, [])
})
