import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import files, { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { renderPage, rscClient } from '@ainess/rsc-client'
import { rscClientFromConfig } from '@ainess/rsc-client/config-center'
import { parseWebManifest, WEB_MANIFEST } from '@ainess/rsc-client/manifest'
import { configCenter } from '../../config-center-client/dist/index.js'
import {
  configMessageFrames, configWatchMethod, decodeConfigWatchRequest, encodeConfigMessage,
} from '../../config-center-client/dist/protocol.js'
import { RpcMode, RpcServer } from '../../rpc/dist/index.js'
import { buildWeb } from '../../rsc-site-build/dist/index.js'
import { Context } from '@deepseek-ai/cordis'
import { createElement } from 'react'

test('exports a Cordis plugin named rsc-client', () => {
  assert.equal(rscClient({ directory: './release' }).name, 'rsc-client')
})

test('exports a configuration center adapter for an RSC website', () => {
  const plugin = rscClientFromConfig({ namespace: 'site', paths: [['metadata']] })
  assert.equal(typeof plugin.apply, 'function')
})

test('rejects empty Controller injection slots before creating a Cordis plugin', () => {
  assert.throws(() => rscClient({ directory: './release', inject: new Array(1) }), TypeError)
})

test('rejects a Controller which did not go through the website build', async () => {
  const request = /** @type {Parameters<typeof renderPage>[0]} */ ({})
  await assert.rejects(renderPage(request, createElement('main')), /buildWeb/)
})

test('rejects a generated page reference supplied without props', async () => {
  const request = {}
  const target = { moduleId: 'shop', buildId: 'v1', entryId: 'catalog' }
  await assert.rejects(Reflect.apply(renderPage, undefined, [request, target]), /props/)
})

test('rejects an invalid website manifest before installing Controller routes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-web-manifest-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'web-manifest.json'), JSON.stringify({ version: 0 }))
  const app = defineApp({ plugins: [use(http), use(rscClient({ directory }))] })
  await assert.rejects(app.start(), error => error instanceof Error &&
    error.cause instanceof TypeError && /web manifest/.test(error.cause.message))
})

/** @param {import('node:test').TestContext} t */
async function createSiteSandbox(t) {
  const sandbox = await mkdtemp(join(tmpdir(), 'ainess-web-startup-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  const webPackage = fileURLToPath(new URL('../', import.meta.url))
  const modules = join(sandbox, 'node_modules')
  await mkdir(join(modules, '@ainess'), { recursive: true })
  const dependencies = ['@ainess/http', '@ainess/rsc', 'react', 'react-dom', 'react-server-dom-webpack']
  await Promise.all(dependencies.map(name => symlink(join(webPackage, 'node_modules', name),
    join(modules, name), 'junction')))
  return { sandbox, webPackage, runtime: join(modules, '@ainess/rsc-client') }
}

/** @param {import('node:test').TestContext} t @param {Record<string, string>} publicFiles */
async function publishShop(t, publicFiles = {}) {
  const { sandbox, webPackage, runtime } = await createSiteSandbox(t)
  await symlink(webPackage, runtime, 'junction')
  const root = join(sandbox, 'source')
  await cp(fileURLToPath(new URL('./fixtures/shop/', import.meta.url)), root, { recursive: true })
  for (const [name, content] of Object.entries(publicFiles)) {
    const file = join(root, 'public', name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  const directory = join(sandbox, 'release')
  await buildWeb({ root, outputDir: directory, layout: 'src/web/layout.tsx', moduleId: 'shop', buildId: 'abort' })
  return directory
}

const metadataSource = { namespace: 'site', paths: [['metadata']] }
const metadataPath = metadataSource.paths[0]

/** @param {import('node:test').TestContext} t @param {import('../../config-center-client/dist/index.js').ConfigValue} initial */
async function watchWebsite(t, initial) {
  const changes = new EventEmitter()
  const events = new EventEmitter()
  let current = initial
  let requests = 0
  const server = await RpcServer.listen({
    host: '127.0.0.1', port: 0,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ data, signal }) {
        requests++
        assert.deepEqual(decodeConfigWatchRequest(data).subscriptions, [metadataSource])
        const pending = on(changes, 'update', { signal })
        let revision = 0
        try {
          yield* configMessageFrames(encodeConfigMessage({
            type: 'snapshot', epoch: 'website', revision,
            configs: [{ namespace: 'site', values: [{ path: metadataPath, value: current }] }],
          }))
          for await (const [value] of pending) {
            yield* configMessageFrames(encodeConfigMessage({
              type: 'delta', epoch: 'website', revision: ++revision, namespace: 'site',
              changes: [{ op: 'set', path: metadataPath, value }],
            }))
          }
        } catch (error) {
          if (!signal.aborted) throw error
        } finally {
          await pending.return?.()
          events.emit('watch closed')
        }
      },
    }],
  })
  t.after(() => server.close())
  return {
    plugin: configCenter({ address: server.address, onError: error => events.emit('diagnosed', error) }),
    get requests() { return requests },
    /** @param {import('../../config-center-client/dist/index.js').ConfigValue} metadata */
    publish(metadata) {
      current = metadata
      changes.emit('update', metadata)
    },
    diagnosed: () => once(events, 'diagnosed', { signal: t.signal }),
    whenClosed: () => once(events, 'watch closed', { signal: t.signal }),
  }
}

/** @param {string} origin @param {AbortSignal} signal @param {string} [path] */
async function readWebsite(origin, signal, path = '/') {
  const response = await fetch(origin + path, { signal })
  assert.equal(response.status, 200)
  return response.text()
}

/** @param {string} origin @param {AbortSignal} signal @param {RegExp} content */
async function waitForWebsite(origin, signal, content) {
  for (;;) {
    const html = await readWebsite(origin, signal)
    if (content.test(html)) return html
    await delay(15, undefined, { signal })
  }
}

function gate() {
  let release = () => {}
  const promise = new Promise(resolve => { release = () => resolve(undefined) })
  return { promise, release }
}

test('fixed options retain metadata supplied during the request context callback', { timeout: 5_000 }, async t => {
  const directory = await publishShop(t)
  const app = new Context()
  t.after(() => app.fiber.dispose())
  let title = 'Before context'
  await app.plugin(http).await()
  await app.plugin(rscClient({
    directory,
    get title() { return title },
    context() { title = 'After context' },
  })).await()
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  assert.match(await readWebsite(`http://127.0.0.1:${address.port}`, t.signal), /<title>After context<\/title>/)
})

test('applies updated website metadata to new requests and keeps the configuration already chosen for a request', {
  timeout: 12_000,
}, async t => {
  const directory = await publishShop(t, { 'status.txt': 'ready' })
  const watch = await watchWebsite(t, { title: 'Remote title', lang: 'en' })
  const entered = gate()
  const held = gate()
  let publicationReads = 0
  class SiteOptions {
    #directory = directory
    #held = held

    get directory() {
      publicationReads++
      return this.#directory
    }
    get title() { return 'Local title' }

    /** @param {Parameters<NonNullable<import('@ainess/rsc-client').WebOptions['context']>>[0]} request */
    async context(request) {
      if (request.query.hold) {
        entered.release()
        await this.#held.promise
      }
      return null
    }
  }
  const app = await defineApp({
    services: false,
    plugins: [
      use(http),
      use(watch.plugin),
      use(rscClientFromConfig(metadataSource), Object.freeze(new SiteOptions())),
    ],
    entries: [use(httpListener, { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 0 })],
  }).start({ signal: t.signal })
  try {
    const address = app.ctx.http.address()
    assert.ok(address)
    const origin = `http://127.0.0.1:${address.port}`
    const initial = await readWebsite(origin, t.signal)
    assert.match(initial, /<html lang="en"><head><title>Local title<\/title>/)
    const readsAtStartup = publicationReads

    const previous = readWebsite(origin, t.signal, '/?hold=1')
    await Promise.race([entered.promise, previous.then(() => assert.fail('The held request completed too soon'))])
    watch.publish({ title: 'Another remote title', lang: 'fr' })

    const updated = await waitForWebsite(origin, t.signal, /<html lang="fr">/)
    assert.match(updated, /<html lang="fr"><head><title>Local title<\/title>/)
    assert.deepEqual(app.ctx.http.address(), address)
    held.release()
    assert.match(await previous, /<html lang="en"><head><title>Local title<\/title>/)

    watch.publish({ lang: 'ja' })
    await waitForWebsite(origin, t.signal, /<html lang="ja">/)
    assert.equal(publicationReads, readsAtStartup)

    const invalid = watch.diagnosed()
    watch.publish({ lang: 1 })
    assert.match(String((await invalid)[0]), /lang/)
    assert.match(await readWebsite(origin, t.signal), /<html lang="ja"><head><title>Local title<\/title>/)

    const unknown = watch.diagnosed()
    watch.publish({ directory: './another-release', lang: 'de' })
    assert.match(String((await unknown)[0]), /directory/)
    assert.match(await readWebsite(origin, t.signal), /<html lang="ja">/)
    assert.equal(await readWebsite(origin, t.signal, '/status.txt'), 'ready')
    assert.equal(watch.requests, 1)

    const closed = watch.whenClosed()
    await app.stop()
    await closed
    await assert.rejects(fetch(origin, { signal: t.signal }), { name: 'TypeError' })
  } finally {
    held.release()
    await app.stop()
  }
})

test('selects website metadata after preceding HTTP middleware has finished', { timeout: 10_000 }, async t => {
  const directory = await publishShop(t)
  const importStarted = 'ainess:web:test:metadata-import-started'
  await pauseImport(join(directory, 'layout.mjs'), importStarted)
  const watch = await watchWebsite(t, { lang: 'en' })
  const app = new Context()
  const entered = gate()
  const held = gate()
  try {
    await app.plugin(http).await()
    await app.plugin(watch.plugin).await()
    const importing = once(process, importStarted, { signal: t.signal })
    const site = app.plugin(rscClientFromConfig(metadataSource), { directory })
    const [resume] = await Promise.race([importing, site.await().then(() => assert.fail('Started before import'))])
    try {
      app.http.use(async (request, next) => {
        if (request.query.hold) {
          entered.release()
          await held.promise
        }
        return next()
      })
    } finally {
      resume()
    }
    await site.await()
    await app.plugin(httpListener, { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 0 }).await()
    const address = app.http.address()
    assert.ok(address)
    const origin = `http://127.0.0.1:${address.port}`
    const pending = readWebsite(origin, t.signal, '/?hold=1')
    await Promise.race([entered.promise, pending.then(() => assert.fail('Request passed the middleware'))])
    watch.publish({ lang: 'fr' })
    await waitForWebsite(origin, t.signal, /<html lang="fr">/)
    held.release()
    assert.match((await pending).slice(0, 120), /<html lang="fr">/)
  } finally {
    held.release()
    await app.fiber.dispose()
  }
})

test('keeps metadata bindings isolated when two hosted sites share a configuration Watch', {
  timeout: 10_000,
}, async t => {
  const directory = await publishShop(t)
  const watch = await watchWebsite(t, { title: 'Remote site', lang: 'en' })
  const app = new Context()
  try {
    await app.plugin(watch.plugin).await()
    const site = rscClientFromConfig(metadataSource)
    const mount = async (/** @type {string | undefined} */ lang) => {
      const scope = app.isolate('http')
      await scope.plugin(http).await()
      await scope.plugin(site, { directory, lang }).await()
      await scope.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
      const address = scope.http.address()
      assert.ok(address)
      return `http://127.0.0.1:${address.port}`
    }
    const first = await mount('ja')
    const second = await mount(undefined)
    assert.match(await readWebsite(first, t.signal), /<html lang="ja">/)
    assert.match(await readWebsite(second, t.signal), /<html lang="en">/)
    watch.publish({ title: 'Updated site', lang: 'fr' })
    await waitForWebsite(first, t.signal, /<html lang="ja"><head><title>Updated site<\/title>/)
    await waitForWebsite(second, t.signal, /<html lang="fr"><head><title>Updated site<\/title>/)
    assert.equal(watch.requests, 1)
  } finally {
    await app.fiber.dispose()
  }
})

test('waits for locally declared services and withdraws the website when they are removed', {
  timeout: 12_000,
}, async t => {
  const directory = await publishShop(t)
  const watch = await watchWebsite(t, { title: 'Injected site' })
  const app = new Context()
  try {
    await app.plugin(http).await()
    await app.plugin(watch.plugin).await()
    await app.plugin(httpListener, { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 0 }).await()
    const address = app.http.address()
    assert.ok(address)
    const origin = `http://127.0.0.1:${address.port}`
    const site = app.plugin(rscClientFromConfig(metadataSource), { directory, inject: ['websiteAuditToken'] })

    const request = async () => {
      const response = await fetch(origin, { signal: t.signal })
      return { status: response.status, body: await response.text() }
    }
    assert.equal((await request()).status, 404)
    const mountProvider = () => app.plugin(ctx => { ctx.provide('websiteAuditToken', true) }).await()
    const provider = await mountProvider()
    await site.await()
    assert.match(await readWebsite(origin, t.signal), /<title>Injected site<\/title>/)
    watch.publish({ title: 'Updated document' })
    await waitForWebsite(origin, t.signal, /<title>Updated document<\/title>/)

    const closed = watch.whenClosed()
    await provider.dispose()
    await closed
    assert.equal((await request()).status, 404)

    await mountProvider()
    let resumed = await request()
    while (resumed.status === 404) {
      await delay(15, undefined, { signal: t.signal })
      resumed = await request()
    }
    assert.equal(resumed.status, 200)
    assert.match(resumed.body, /<title>Updated document<\/title>/)
  } finally {
    await app.fiber.dispose()
  }
})

test('application cancellation ends a pending local dependency before starting the website Watch', {
  timeout: 5_000,
}, async t => {
  const watch = await watchWebsite(t, { title: 'Pending site' })
  const configured = rscClientFromConfig(metadataSource)
  const entered = gate()
  const startup = new AbortController()
  const reason = new Error('Cancelled before the local website dependency')
  /** @type {typeof configured} */
  const observed = {
    ...configured,
    apply(ctx, options) {
      const pending = configured.apply(ctx, options)
      entered.release()
      return pending
    },
  }
  const app = defineApp({
    services: false,
    plugins: [
      use(http),
      use(watch.plugin),
      use(observed, { directory: './unused-release', inject: ['websiteAuditToken'] }),
    ],
    entries: [use(() => assert.fail('A pending website must prevent entries from starting'))],
  })
  const starting = app.start({ signal: AbortSignal.any([startup.signal, t.signal]) })
  const rejected = assert.rejects(starting, error => error === reason)
  await Promise.race([entered.promise, rejected.then(() => assert.fail('The website did not start waiting'))])
  startup.abort(reason)
  await rejected
  assert.equal(watch.requests, 0)
})

test('rejects invalid initial metadata before opening the publication or listener', { timeout: 5_000 }, async t => {
  const watch = await watchWebsite(t, { lang: true })
  const app = defineApp({
    services: false,
    plugins: [
      use(http),
      use(watch.plugin),
      use(rscClientFromConfig(metadataSource), { directory: './unused-release' }),
    ],
    entries: [use(() => assert.fail('Invalid metadata must prevent entries from starting'))],
  })
  const closed = watch.whenClosed()
  await assert.rejects(app.start({ signal: t.signal }), error => error instanceof Error &&
    error.cause instanceof TypeError && /lang/.test(error.cause.message))
  await closed
})

test('withdraws a configured site while its native layout is loading and remounts when configuration returns', {
  timeout: 10_000,
}, async t => {
  const directory = await publishShop(t)
  const importStarted = 'ainess:web:test:config-import-started'
  await pauseImport(join(directory, 'layout.mjs'), importStarted)
  const watch = await watchWebsite(t, { title: 'Loaded site' })
  const app = new Context()
  try {
    await app.plugin(http).await()
    const center = app.plugin(watch.plugin)
    await center.await()
    const entered = once(process, importStarted, { signal: t.signal })
    const site = app.plugin(rscClientFromConfig(metadataSource), { directory })
    const [release] = await Promise.race([entered, site.await().then(() => assert.fail('Started before import'))])
    const deadline = new AbortController()
    const closed = watch.whenClosed()
    const disposing = center.dispose()
    try {
      await Promise.race([Promise.all([disposing, closed]), delay(1_000, undefined, { signal: deadline.signal }).then(() => {
        assert.fail('Configuration withdrawal still waiting for module evaluation')
      })])
    } finally {
      deadline.abort()
      release()
      await disposing
    }
    await app.plugin(watch.plugin).await()
    await site.await()
    await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
    const address = app.http.address()
    assert.ok(address)
    assert.match(await readWebsite(`http://127.0.0.1:${address.port}`, t.signal), /<title>Loaded site<\/title>/)
    assert.equal(watch.requests, 2)
  } finally {
    await app.fiber.dispose()
  }
})

test('the public website manifest parser rejects missing page entries and non-Unicode asset paths', async t => {
  const directory = await publishShop(t, { 'cart-🛒.txt': 'ready' })
  const manifest = parseWebManifest(JSON.parse(await readFile(join(directory, WEB_MANIFEST), 'utf8')))
  assert.ok(manifest.publicAssets.includes('cart-🛒.txt'))
  const sparse = manifest.pages.slice()
  sparse.length++
  assert.throws(() => parseWebManifest({ ...manifest, pages: sparse }), /manifest pages/)
  assert.throws(() => parseWebManifest({ ...manifest, publicAssets: ['invalid-\uD800.txt'] }), /asset list/)
  assert.throws(() => parseWebManifest({ ...manifest, clientAssets: ['client/invalid-\uD800.js'] }), /asset list/)
})

test('separate site installations share page lookup and isolate requests, builds and unloading', async t => {
  const { sandbox, webPackage, runtime } = await createSiteSandbox(t)
  await mkdir(runtime)
  await cp(join(webPackage, 'package.json'), join(runtime, 'package.json'))
  await cp(join(webPackage, 'dist'), join(runtime, 'dist'), { recursive: true })
  await symlink(join(webPackage, 'node_modules'), join(runtime, 'node_modules'), 'junction')
  const deployed = /** @type {typeof import('@ainess/rsc-client')} */ (
    await import(pathToFileURL(join(runtime, 'dist/index.js')).href)
  )
  assert.notEqual(deployed.renderPage, renderPage)

  await writeFile(join(sandbox, 'layout.tsx'), 'export default ({ children }) => <main>{children}</main>')
  await writeFile(join(sandbox, 'Page.tsx'), 'export default ({ value }) => <h1>{value}</h1>')

  const app = new Context()
  try {
    await app.plugin(http).await()
    /** @type {{ request: Parameters<typeof renderPage>[0], target: { moduleId: string, buildId: string, entryId: string } }[]} */
    const visited = []
    /** @param {string} buildId */
    async function mount(buildId) {
      const controllers = join(sandbox, buildId)
      await mkdir(controllers)
      await writeFile(join(controllers, `${buildId}.controller.tsx`), `
        import { renderPage } from '@ainess/rsc-client'
        import Page from '../Page.js'
        export default () => ({ method: 'GET', middlewares: [
          request => renderPage(request, <Page value={request.query.value} />),
        ] })
      `)
      const directory = join(sandbox, `${buildId}-release`)
      const { build, pages } = await buildWeb({
        root: sandbox, outputDir: directory, layout: 'layout.tsx', controllers, moduleId: 'shop', buildId,
      })
      const fiber = app.plugin(rscClient({ directory, async context(request) {
        visited.push({ request, target: { ...build, entryId: pages[0].entryId } })
        if (request.query.fail) request.throw(422, 'fixture could not render')
      } }))
      await fiber.await()
      return fiber
    }

    const first = await mount('first')
    await mount('second')
    await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
    const address = app.http.address()
    assert.ok(address)
    const origin = `http://127.0.0.1:${address.port}`
    const [left, right, failed] = await Promise.all([
      fetch(`${origin}/first?value=left`), fetch(`${origin}/second?value=right`), fetch(`${origin}/first?fail=1`),
    ])
    const [firstPage, secondPage, failure] = await Promise.all([left.text(), right.text(), failed.text()])
    assert.deepEqual([left.status, right.status, failed.status], [200, 200, 422])
    assert.match(firstPage, /<h1>left<\/h1>/)
    assert.match(secondPage, /<h1>right<\/h1>/)
    assert.equal(failure, 'fixture could not render')
    assert.equal(visited.length, 3)
    for (const { request, target } of visited) {
      await assert.rejects(deployed.renderPage(request, target, {}), /No web publication is installed/)
    }

    await first.dispose()
    const [removed, remaining] = await Promise.all([
      fetch(`${origin}/first?value=gone`), fetch(`${origin}/second?value=retained`),
    ])
    await removed.text()
    assert.equal(removed.status, 404)
    assert.equal(remaining.status, 200)
    assert.match(await remaining.text(), /<h1>retained<\/h1>/)
  } finally {
    await app.fiber.dispose()
  }
})

test('disposing the site ends a page request while its context callback is pending', { timeout: 5_000 }, async t => {
  const directory = await publishShop(t)
  const app = new Context()
  const startup = new AbortController()
  let markEntered = () => {}
  let resume = () => {}
  const entered = new Promise(resolve => { markEntered = () => resolve(undefined) })
  const pending = new Promise(resolve => { resume = () => resolve(undefined) })
  t.after(async () => {
    resume()
    await app.fiber.dispose()
  })
  await app.plugin(http).await()
  const site = app.plugin(rscClient({ directory, signal: startup.signal, async context() {
    markEntered()
    await pending
    return null
  } }))
  await site.await()
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  startup.abort()
  const url = `http://127.0.0.1:${address.port}/`
  const response = fetch(url).then(async response => {
    await response.text()
    return response.status
  })
  try {
    await entered
    await site.dispose()
    assert.equal(await Promise.race([response, delay(500, 'pending', { ref: false })]), 404)
  } finally {
    resume()
    await response
  }
})

test('a website context failure reaches HTTP middleware even if the response was destroyed', async t => {
  const directory = await publishShop(t)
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
  const failure = new Error('website context failed')
  await app.plugin(rscClient({ directory, context(request) {
    request.res.destroy()
    throw failure
  } })).await()
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  await assert.rejects(fetch(`http://127.0.0.1:${address.port}/`))
  assert.equal(await observed, failure)
})

test('default site startup reads its RSC manifest once in the host', async t => {
  const directory = await publishShop(t)
  const manifest = join(await realpath(directory), 'rsc', 'rsc-manifest.json')
  let reads = 0
  const originalRead = files.readFile
  /** @param {Parameters<typeof files.readFile>} args */
  function observeRead(...args) {
    if (String(args[0]) === manifest) reads++
    return Reflect.apply(originalRead, files, args)
  }
  const read = t.mock.method(files, 'readFile', observeRead)
  syncBuiltinESMExports()
  t.after(() => {
    read.mock.restore()
    syncBuiltinESMExports()
  })

  const app = await defineApp({ plugins: [use(http), use(rscClient({ directory }))] }).start()
  t.after(() => app.stop())
  assert.equal(reads, 1)
})

test('rejects an invalid layout export during startup', async t => {
  const directory = await publishShop(t)
  await writeFile(join(directory, 'layout.mjs'), "export default { $$typeof: Symbol.for('audit.invalid') }\n")
  const app = defineApp({ plugins: [use(http), use(rscClient({ directory }))] })
  await assert.rejects(app.start(), error => error instanceof Error &&
    error.cause instanceof TypeError && /default component/.test(error.cause.message))
})

test('public assets preserve literal and URI-escaped URL segments for GET and HEAD', async t => {
  const filename = 'guide:copy+1$@&=,.txt'
  const path = `/manual/${filename}`
  const directory = await publishShop(t, {
    [`manual/${filename}`]: 'asset',
    [`manual/${filename.replace(':', '%3A')}`]: 'literal percent',
    'manual/head:override.txt': 'asset with a separate HEAD route',
  })
  const app = await defineApp({
    plugins: [
      use(http),
      use({
        inject: ['http'],
        apply(ctx) {
          ctx.http.route('HEAD', '/manual/head::override.txt', request => {
            request.set('X-Original-URL', request.originalUrl)
            request.set('X-Query-Value', String(request.query.mode))
            request.status = 202
          })
          ctx.http.use(async (request, next) => {
            await next()
            request.set('X-Restored-URL', request.url)
          })
        },
      }),
      use(rscClient({ directory })),
    ],
    entries: [use(httpListener, { host: '127.0.0.1', port: 0 })],
  }).start()
  t.after(() => app.stop())
  const address = app.ctx.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`

  for (const asset of [path, `/manual/${encodeURIComponent(filename)}`]) {
    const get = await fetch(origin + asset)
    assert.equal(get.status, 200, asset)
    assert.equal(await get.text(), 'asset')
    const head = await fetch(origin + asset, { method: 'HEAD' })
    assert.equal(head.status, 200, asset)
    assert.equal(head.headers.get('content-length'), '5')
    assert.equal(await head.text(), '')
  }
  const literalPercent = await fetch(origin + `/manual/${encodeURIComponent(filename.replace(':', '%3A'))}`)
  assert.equal(literalPercent.status, 200)
  assert.equal(await literalPercent.text(), 'literal percent')
  for (const separator of ['%2F', '%5C']) {
    const encoded = await fetch(origin + `/manual${separator}${encodeURIComponent(filename)}`)
    assert.equal(encoded.status, 404)
    await encoded.text()
  }

  const explicit = '/manual/head%3Aoverride.txt?mode=one%2Ftwo%2Bthree'
  const head = await fetch(origin + explicit, { method: 'HEAD' })
  assert.equal(head.status, 202)
  assert.equal(head.headers.get('X-Original-URL'), explicit)
  assert.equal(head.headers.get('X-Restored-URL'), explicit)
  assert.equal(head.headers.get('X-Query-Value'), 'one/two+three')
})

test('encoded semicolons do not redirect public assets to a semicolon-delimited route prefix', async t => {
  const directory = await publishShop(t, {
    readme: 'prefix file',
    'readme;note.txt': 'separate asset',
    'readme:part': 'prefix file with a colon',
    'readme:part;note.txt': 'separate asset with a colon',
  })
  for (const useSemicolonDelimiter of [true, false]) {
    // The HTTP plugin forwards this router-specific setting in JavaScript.
    /** @type {NonNullable<import('@ainess/http').HttpOptions['router']> & { useSemicolonDelimiter: boolean }} */
    const router = { useSemicolonDelimiter }
    const app = await defineApp({
      plugins: [
        use(http, { router }),
        use(rscClient({ directory })),
      ],
      entries: [use(httpListener, { host: '127.0.0.1', port: 0 })],
    }).start()
    try {
      const address = app.ctx.http.address()
      assert.ok(address)
      const origin = `http://127.0.0.1:${address.port}`
      const literal = await fetch(origin + '/readme;note.txt')
      assert.equal(literal.status, 200)
      assert.equal(await literal.text(), useSemicolonDelimiter ? 'prefix file' : 'separate asset')
      for (const path of ['/readme%3Bnote.txt', '/readme%3Apart;note.txt']) {
        const escaped = await fetch(origin + path)
        const body = await escaped.text()
        assert.equal(escaped.status, 404, `${path} returned ${body}`)
      }
    } finally {
      await app.stop()
    }
  }
})

/** @param {string} file @param {string} event */
async function pauseImport(file, event) {
  const source = await readFile(file, 'utf8')
  await writeFile(file, `await new Promise(resolve => process.emit('${event}', resolve))\n${source}`)
}

for (const stage of ['application during layout import', 'plugin during Controller import']) {
  test(`cancels startup from the ${stage}`, { timeout: 10_000 }, async t => {
    const viaApp = stage.startsWith('application')
    const directory = await publishShop(t)
    const pending = join(directory, viaApp ? 'layout.mjs' : 'controllers/index.controller.js')
    const importStarted = 'ainess:web:test:import-started'
    await pauseImport(pending, importStarted)
    const abort = new AbortController()
    const reason = new Error('Startup cancelled')
    const site = rscClient({ directory, signal: viaApp ? undefined : abort.signal })
    const app = defineApp({ plugins: [use(http), use(site)] })
    const entered = once(process, importStarted, { signal: t.signal })
    const rejected = assert.rejects(app.start(viaApp ? { signal: abort.signal } : undefined),
      error => viaApp ? error === reason : error instanceof Error && error.cause === reason)
    // Surface setup failure immediately instead of waiting for an import that never began.
    const [release] = await Promise.race([entered, rejected.then(() => assert.fail('Startup ended before import'))])
    const deadline = new AbortController()
    try {
      abort.abort(reason)
      await Promise.race([rejected, delay(1_000, undefined, { signal: deadline.signal }).then(() => {
        assert.fail('Startup still waiting for module evaluation')
      })])
    } finally {
      deadline.abort()
      release()
      await rejected
    }
  })
}

test('removing an injected service cancels the pending startup and permits reactivation', {
  timeout: 10_000,
}, async t => {
  const directory = await publishShop(t)
  const importStarted = 'ainess:web:test:inject-import-started'
  await pauseImport(join(directory, 'layout.mjs'), importStarted)
  const ctx = new Context()
  try {
    await ctx.plugin(http).await()
    const mountProvider = () => ctx.plugin(provider => { provider.provide('auditToken', true) })
    const provider = mountProvider()
    await provider.await()
    const entered = once(process, importStarted, { signal: t.signal })
    const site = ctx.plugin(rscClient({ directory, inject: ['auditToken'] }))
    const [release] = await Promise.race([entered, site.await().then(() => assert.fail('Started before import'))])
    const deadline = new AbortController()
    const disposing = provider.dispose()
    try {
      await Promise.race([disposing, delay(1_000, undefined, { signal: deadline.signal }).then(() => {
        assert.fail('Provider disposal still waiting for module evaluation')
      })])
    } finally {
      deadline.abort()
      release()
      await disposing
    }
    await mountProvider().await()
    await site.await()
    await ctx.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
    const address = ctx.http.address()
    assert.ok(address)
    const response = await fetch(`http://127.0.0.1:${address.port}/api/health`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { status: 'ready' })
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a website manifest read failure with a cancellation cause still fails startup', { timeout: 5_000 }, async t => {
  const directory = await publishShop(t)
  const manifest = join(await realpath(directory), WEB_MANIFEST)
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const provider = app.plugin(ctx => { ctx.provide('auditToken', true) })
  await provider.await()
  let markEntered = () => {}
  const entered = new Promise(resolve => { markEntered = () => resolve(undefined) })
  const failure = new Error('website manifest storage failed')
  const original = files.readFile
  const read = t.mock.method(files, 'readFile', async (/** @type {Parameters<typeof files.readFile>} */ ...args) => {
    if (args[0] !== manifest) return Reflect.apply(original, files, args)
    const options = args[1]
    assert.ok(options && typeof options === 'object' && options.signal)
    const { signal } = options
    const stopped = once(signal, 'abort', { signal: t.signal })
    markEntered()
    await stopped
    failure.cause = signal.reason
    throw failure
  })
  syncBuiltinESMExports()
  t.after(() => {
    read.mock.restore()
    syncBuiltinESMExports()
  })

  const plugin = rscClient({ directory, inject: ['auditToken'] })
  let apply = Promise.resolve()
  const site = app.plugin({ ...plugin, apply(ctx) {
    return apply = plugin.apply(ctx)
  } })
  const startup = Promise.allSettled([site.await()])
  await Promise.race([entered, startup.then(() => assert.fail('The site ended before reading its manifest'))])
  const outcome = Promise.allSettled([apply])
  const removal = Promise.allSettled([provider.dispose()])
  const [result] = await outcome
  await removal
  assert.equal(result.status, 'rejected')
  assert.equal(result.reason, failure)
})

test('updating a parent cancels the old layout wait and starts the replacement site', { timeout: 10_000 }, async t => {
  const previous = await publishShop(t)
  const replacement = await publishShop(t)
  const importStarted = 'ainess:web:test:parent-update-import'
  await pauseImport(join(previous, 'layout.mjs'), importStarted)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(http).await()
  const entered = once(process, importStarted, { signal: t.signal })
  const parent = ctx.plugin({
    /** @param {Context} child @param {string} directory */
    async apply(child, directory) {
      await child.plugin(rscClient({ directory })).await()
    },
  }, previous)
  const [release] = await Promise.race([entered, parent.await().then(() => assert.fail('Started before import'))])
  const deadline = new AbortController()
  const updated = parent.update(replacement, true)
  try {
    await Promise.race([updated, delay(1_500, undefined, { signal: deadline.signal }).then(() => {
      assert.fail('Parent update still waiting for the old layout import')
    })])
    await ctx.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
    const address = ctx.http.address()
    assert.ok(address)
    const response = await fetch(`http://127.0.0.1:${address.port}/api/health`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { status: 'ready' })
  } finally {
    deadline.abort()
    release()
    await updated
  }
})
