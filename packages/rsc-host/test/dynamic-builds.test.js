import assert from 'node:assert/strict'
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { defineController, http, httpListener } from '@ainess/http'
import { getHttpRequestSignal } from '@ainess/http/request-signal'
import { openRscArtifact } from '@ainess/rsc/artifact'
import { startRscArtifactWorker } from '@ainess/rsc/worker'
import { buildRscModule } from '@ainess/rsc-build'
import { mountRscHost, mountRscHostRenderer } from '@ainess/rsc-host'
import { Context } from '@deepseek-ai/cordis'
import { decodeRscNavigation } from '../dist/navigation-stream.js'

/** @typedef {import('@ainess/rsc-host').RscHostBuild} RscHostBuild */

const assetsPath = '/assets'
const media = 'application/vnd.ainess.rsc-navigation.v1'
const page = { path: '/:moduleId/:buildId', clientEntry: '/hydrate.mjs' }
const packageModules = fileURLToPath(new URL('../node_modules', import.meta.url))

/** @param {import('node:test').TestContext} t */
async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-host-dynamic-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await symlink(packageModules, join(directory, 'node_modules'), 'junction')
  return directory
}

/**
 * @param {import('node:test').TestContext} t
 * @param {string} workspace
 * @param {string} moduleId
 * @param {string} buildId
 */
async function publish(t, workspace, moduleId, buildId) {
  const root = join(workspace, `source-${moduleId}-${buildId}`)
  const outputDir = join(workspace, `published-${moduleId}-${buildId}`)
  const label = `${moduleId} ${buildId}`
  await mkdir(root)
  await Promise.all([
    writeFile(join(root, 'page.jsx'), `
      import Card from './card.jsx'
      export default function Page() { return <Card /> }
    `),
    writeFile(join(root, 'card.jsx'), `
      'use client'
      import './card.css'
      export default function Card() { return <h1>${label}</h1> }
    `),
    writeFile(join(root, 'card.css'), `h1 { --build: "${label}"; }\n`),
  ])
  const manifest = await buildRscModule({
    root, outputDir, moduleId, buildId, entries: { view: { source: './page.jsx' } },
  })
  const artifact = await openRscArtifact(outputDir)
  const renderer = await startRscArtifactWorker(artifact, { signal: AbortSignal.timeout(5_000) })
  t.after(() => renderer.close())
  // The provider uses a Worker. The host receives the directory and performs its own verification.
  const registration = { directory: outputDir, renderer }
  const { browser, server } = manifest.targets
  const style = manifest.styles?.[0]
  assert.ok(browser && style)
  const prefix = `${assetsPath}/${moduleId}/${buildId}`
  return { registration, label, browser: `${prefix}/${browser}`, style: `${prefix}/${style}`,
    server: `${prefix}/${server}`, browserFile: join(outputDir, browser), styleFile: join(outputDir, style) }
}

/** @param {import('node:test').TestContext} t */
async function createHttp(t) {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  return app
}

/** @param {Context} app */
async function listen(app) {
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  /** @param {string} path @param {RequestInit} [options] */
  return (path, options) => fetch(`http://127.0.0.1:${address.port}${path}`, options)
}

/** @param {string} moduleId @param {string} buildId @param {string} [entryId] */
function content(moduleId, buildId, entryId = 'view') {
  return { slots: [{ target: { moduleId, buildId, entryId }, input: null, context: null }] }
}

/** @type {import('@ainess/rsc-host').RscHostPage['resolve']} */
const resolvePage = request => {
  const { moduleId, buildId } = request.params
  assert.ok(moduleId && buildId)
  return content(moduleId, buildId, request.query.entry === 'missing' ? 'missing' : 'view')
}

/** @template T */
function deferred() {
  let resolve = (/** @type {T} */ _value) => {}
  /** @type {Promise<T>} */
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('one running host serves a new module and retains both versions of its SSR and browser assets', {
  timeout: 15_000,
}, async t => {
  const directory = await workspace(t)
  const initial = await publish(t, directory, 'home', 'v1')
  const app = await createHttp(t)
  /** @type {Map<string, RscHostBuild>} */
  const published = new Map()
  /** @type {string[]} */
  const resolved = []
  const host = await mountRscHost(app.http, {
    assetsPath,
    builds: [initial.registration],
    async resolveBuild(target) {
      const { moduleId, buildId } = target
      assert.deepEqual(target, { moduleId, buildId })
      const key = `${moduleId}/${buildId}`
      resolved.push(key)
      return published.get(key)
    },
    pages: [{ ...page, resolve: resolvePage }],
  })
  t.after(() => host.close())
  const request = await listen(app)
  assert.match(await (await request('/home/v1')).text(), /<h1>home v1<\/h1>/)
  assert.deepEqual(resolved, [])

  const v1 = await publish(t, directory, 'catalog', 'v1')
  published.set('catalog/v1', v1.registration)
  const first = await request('/catalog/v1')
  assert.equal(first.status, 200)
  const html = await first.text()
  assert.ok(html.includes('<h1>catalog v1</h1>'))
  assert.ok(html.includes(v1.browser) && html.includes(v1.style))

  const v2 = await publish(t, directory, 'catalog', 'v2')
  published.set('catalog/v2', v2.registration)
  const navigation = await request('/catalog/v2', { headers: { Accept: media } })
  assert.equal(navigation.status, 200)
  assert.equal(navigation.headers.get('content-type')?.split(';')[0], media)
  assert.ok(navigation.body)
  const { metadata, views, completed } = await decodeRscNavigation(navigation.body, t.signal,
    () => stream => new Response(stream).text())
  assert.deepEqual(metadata.builds, [{ moduleId: 'catalog', buildId: 'v2', url: v2.browser }])
  assert.deepEqual(metadata.slotStyles, [[v2.style]])
  assert.match(String(await views[0]), /"catalog\/v2\//)
  await completed

  for (const [buildId, build, other] of /** @type {const} */ ([['v1', v1, v2], ['v2', v2, v1]])) {
    const response = await request(`/catalog/${buildId}`)
    assert.equal(response.status, 200)
    const document = await response.text()
    assert.ok(document.includes(`<h1>${build.label}</h1>`))
    assert.ok(document.includes(build.browser) && document.includes(build.style))
    assert.ok(!document.includes(other.browser) && !document.includes(other.style))
    const js = await request(build.browser)
    assert.equal(js.status, 200)
    assert.equal(await js.text(), await readFile(build.browserFile, 'utf8'))
    const css = await request(build.style)
    assert.equal(css.status, 200)
    assert.equal(await css.text(), await readFile(build.styleFile, 'utf8'))
  }
  assert.deepEqual(resolved, ['catalog/v1', 'catalog/v2'])
})

test('a cold host resolves builds for both direct GET and direct HEAD and serves only public files', {
  timeout: 10_000,
}, async t => {
  const directory = await workspace(t)
  const v1 = await publish(t, directory, 'catalog', 'v1')
  const v2 = await publish(t, directory, 'catalog', 'v2')
  const app = await createHttp(t)
  /** @type {string[]} */
  const resolved = []
  const host = await mountRscHostRenderer(app.http, {
    assetsPath,
    builds: [],
    async resolveBuild({ moduleId, buildId }) {
      resolved.push(`${moduleId}/${buildId}`)
      return buildId === 'v1' ? v1.registration : v2.registration
    },
  })
  t.after(() => host.close())
  const request = await listen(app)

  const js = await request(v1.browser)
  assert.equal(js.status, 200)
  assert.match(js.headers.get('content-type') ?? '', /javascript/)
  assert.equal(await js.text(), await readFile(v1.browserFile, 'utf8'))

  const head = await request(v2.style, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
  const css = await request(v2.style)
  assert.equal(css.status, 200)
  assert.equal(css.headers.get('content-length'), String(Buffer.byteLength(await readFile(v2.styleFile, 'utf8'))))
  assert.equal(await css.text(), await readFile(v2.styleFile, 'utf8'))
  for (const response of [head, css]) {
    assert.match(response.headers.get('content-type') ?? '', /text\/css/)
    assert.equal(response.headers.get('content-length'), css.headers.get('content-length'))
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  }
  assert.equal((await request(v2.server)).status, 404)
  assert.deepEqual(resolved, ['catalog/v1', 'catalog/v2'])
})

test('missing, rejected, mismatched, and corrupt builds can be retried without altering a loaded build', {
  timeout: 10_000,
}, async t => {
  const directory = await workspace(t)
  const v1 = await publish(t, directory, 'catalog', 'v1')
  const v2 = await publish(t, directory, 'catalog', 'v2')
  const otherModule = await publish(t, directory, 'account', 'v2')
  const invalid = join(directory, 'corrupt')
  await cp(v2.registration.directory, invalid, { recursive: true })
  const manifest = (await openRscArtifact(invalid)).manifest
  await appendFile(join(invalid, manifest.targets.server), '// corrupted')
  const failure = new Error('build store unavailable')
  const app = await createHttp(t)
  /** @type {unknown[]} */
  const errors = []
  app.http.use(async (request, next) => {
    try {
      await next()
    } catch (error) {
      if (/** @type {{ status?: number }} */ (error).status === 404) throw error
      errors.push(error)
      request.status = 500
    }
  })
  /** @type {() => RscHostBuild | undefined} */
  let resolve = () => undefined
  let attempts = 0
  const host = await mountRscHost(app.http, {
    assetsPath,
    builds: [v1.registration],
    async resolveBuild(target) {
      assert.deepEqual(target, { moduleId: 'catalog', buildId: 'v2' })
      attempts++
      return resolve()
    },
    pages: [{ ...page, resolve: resolvePage }],
  })
  t.after(() => host.close())
  const request = await listen(app)
  assert.equal((await request('/catalog/v2')).status, 404)
  assert.equal((await request(v2.browser)).status, 404)
  resolve = () => { throw failure }
  assert.equal((await request('/catalog/v2')).status, 500)
  assert.equal(errors[0], failure)
  resolve = () => v1.registration
  assert.equal((await request(v2.browser)).status, 500)
  resolve = () => otherModule.registration
  assert.equal((await request('/catalog/v2')).status, 500)
  resolve = () => ({ ...v2.registration, directory: invalid })
  assert.equal((await request(v2.browser)).status, 500)
  assert.equal(errors.length, 4)
  assert.match(await (await request('/catalog/v1')).text(), /<h1>catalog v1<\/h1>/)

  resolve = () => v2.registration
  assert.equal((await request('/catalog/v2?entry=missing')).status, 404)
  assert.match(await (await request('/catalog/v2')).text(), /<h1>catalog v2<\/h1>/)
  assert.equal(await (await request(v2.browser)).text(), await readFile(v2.browserFile, 'utf8'))
  assert.equal(attempts, 7)
})

test('a cancelled Controller request stops waiting while a simultaneous asset request completes the same load', {
  timeout: 8_000,
}, async t => {
  const directory = await workspace(t)
  const dynamic = await publish(t, directory, 'catalog', 'v1')
  const app = await createHttp(t)
  const cancelled = new AbortController()
  /** @type {ReturnType<typeof deferred<AbortSignal>>} */
  const resolving = deferred()
  /** @type {ReturnType<typeof deferred<void>>} */
  const release = deferred()
  /** @type {ReturnType<typeof deferred<void>>} */
  const joined = deferred()
  /** @type {ReturnType<typeof deferred<void>>} */
  const left = deferred()
  let attempts = 0
  /** @type {unknown[]} */
  const errors = []
  app.http.use(async (request, next) => {
    const handling = next()
    if (request.path === dynamic.browser) joined.resolve()
    try {
      await handling
    } catch (error) {
      errors.push(error)
      throw error
    } finally {
      if (request.path === '/catalog/v1') left.resolve()
    }
  })
  const host = await mountRscHostRenderer(app.http, {
    assetsPath,
    builds: [],
    async resolveBuild(_target, { signal }) {
      const caller = getHttpRequestSignal()
      attempts++
      resolving.resolve(signal)
      await release.promise
      caller?.throwIfAborted()
      return dynamic.registration
    },
  })
  t.after(async () => {
    cancelled.abort()
    release.resolve()
    await host.close()
  })
  app.http.route('GET', page.path, defineController(request =>
    host.renderPage(request, content('catalog', 'v1'), page)))
  const request = await listen(app)
  const first = assert.rejects(request('/catalog/v1', { signal: cancelled.signal }), { name: 'AbortError' })
  const signal = await resolving.promise
  const asset = request(dynamic.browser, { signal: t.signal })
  await joined.promise
  cancelled.abort()
  await Promise.all([first, left.promise])
  assert.equal(signal.aborted, false)
  assert.equal(attempts, 1)
  assert.deepEqual(errors, [])

  release.resolve()
  const response = await asset
  assert.equal(response.status, 200)
  assert.equal(await response.text(), await readFile(dynamic.browserFile, 'utf8'))
  assert.equal(attempts, 1)
})

test('a failed page stops waiting for its other slot while a second request continues the shared resolution', {
  timeout: 8_000,
}, async t => {
  const app = await createHttp(t)
  const asset = '/assets/catalog/pending/browser/index.mjs'
  /** @type {ReturnType<typeof deferred<void>>} */
  const release = deferred()
  /** @type {ReturnType<typeof deferred<void>>} */
  const joined = deferred()
  let pendingAttempts = 0
  let pageFailures = 0
  app.http.use((request, next) => {
    if (request.path === '/multi') {
      request.throw = new Proxy(request.throw, {
        apply(fail, context, args) {
          pageFailures++
          return Reflect.apply(fail, context, args)
        },
      })
    }
    const handling = next()
    if (request.path === asset) joined.resolve()
    return handling
  })
  const host = await mountRscHost(app.http, {
    assetsPath,
    builds: [],
    async resolveBuild({ buildId }) {
      if (buildId === 'pending') {
        pendingAttempts++
        await release.promise
      }
      return undefined
    },
    pages: [{
      ...page,
      path: '/multi',
      resolve: () => ({ slots: [...content('catalog', 'missing').slots, ...content('catalog', 'pending').slots] }),
    }],
  })
  t.after(async () => {
    release.resolve()
    await host.close()
  })
  const request = await listen(app)
  const failed = await request('/multi', { signal: t.signal })
  assert.equal(failed.status, 404)
  await failed.text()
  assert.equal(pageFailures, 1)

  const waiting = request(asset, { signal: t.signal })
  await joined.promise
  release.resolve()
  const missing = await waiting
  assert.equal(missing.status, 404)
  await missing.text()
  assert.equal(pendingAttempts, 1)
  assert.equal(pageFailures, 1)
})

test('host close cancels a shared build resolution and releases HTTP waiters', {
  timeout: 8_000,
}, async t => {
  const app = await createHttp(t)
  /** @type {ReturnType<typeof deferred<AbortSignal>>} */
  const resolving = deferred()
  /** @type {ReturnType<typeof deferred<void>>} */
  const release = deferred()
  /** @type {ReturnType<typeof deferred<void>>} */
  const joined = deferred()
  let attempts = 0
  const asset = '/assets/catalog/v1/browser/index.mjs'
  app.http.use(async (request, next) => {
    const handling = next()
    if (request.path === asset) joined.resolve()
    await handling
  })
  const host = await mountRscHost(app.http, {
    assetsPath,
    builds: [],
    async resolveBuild(_target, { signal }) {
      attempts++
      resolving.resolve(signal)
      await release.promise
      return undefined
    },
    pages: [{ ...page, resolve: () => content('catalog', 'v1') }],
  })
  t.after(async () => {
    release.resolve()
    await host.close()
  })
  const request = await listen(app)
  const pageResponse = request('/catalog/v1', { signal: t.signal })
  const signal = await resolving.promise
  const assetResponse = request(asset, { signal: t.signal })
  await joined.promise
  await host.close()
  assert.equal(signal.aborted, true)
  assert.equal(attempts, 1)
  for (const response of await Promise.all([pageResponse, assetResponse])) {
    assert.equal(response.status, 404)
    await response.text()
  }
  assert.equal((await request(asset)).status, 404)
})
