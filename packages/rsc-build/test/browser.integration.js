import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { getHttpRequestSignal } from '@ainess/http/request-signal'
import { createMicroClient } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { buildRscModule } from '@ainess/rsc-build'
import { createRscClientModuleLoader } from '@ainess/rsc/flight/modules'
import { createRscSsrDecoder } from '@ainess/rsc/flight/ssr'
import { createRscAssetHandler, createRscFlightHandler, createRscFunctionHandler } from '@ainess/rsc/http'
import { createMicroRscFunctionInvoker, createMicroRscRenderer } from '@ainess/rsc/micro'
import { loadRscSsrBuild } from '@ainess/rsc/modules'
import { startRscWorker } from '@ainess/rsc/worker'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { createElement } from 'react'
import { renderToPipeableStream } from 'react-dom/server'

const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const sourceRoot = fileURLToPath(new URL('./fixtures/module/', import.meta.url))
const rendererEntry = new URL('./fixtures/browser-renderer.mjs', import.meta.url)
const host = '127.0.0.1'
const mode = process.env.NODE_ENV === 'production' ? 'production' : 'development'
const contextMarker = 'unused-request-context-must-stay-with-renderer'
const definitions = [
  { moduleId: 'catalog', buildId: 'catalog-1', title: 'Catalog', initial: 3, color: 'red' },
  { moduleId: 'orders', buildId: 'orders-2', title: 'Orders', initial: 7, color: 'blue' },
]

async function buildBrowserAssets() {
  const options = /** @type {const} */ ({
    absWorkingDir: packageRoot,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
    target: 'es2023',
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
  })
  const [runtime, app] = await Promise.all([
    build({ ...options, stdin: { resolveDir: packageRoot, contents: `
      export { default as React } from 'react'
      export { default as ReactDOM } from 'react-dom'
      export { default as JSX } from 'react/jsx-runtime'
      export { hydrateRoot } from 'react-dom/client'
    ` } }),
    build({ ...options, entryPoints: ['./test/fixtures/browser-client.mjs'], external: ['react', 'react-dom/*', 'react-dom'] }),
  ])
  return new Map([
    ['/host/runtime.mjs', runtime.outputFiles[0].text],
    ['/host/hydrate.mjs', app.outputFiles[0].text],
    ['/host/react.mjs', `import { React } from './runtime.mjs'
      export default React
      export const { createElement, useActionState, useEffect, useState } = React`],
    ['/host/react-dom.mjs', `export { ReactDOM as default } from './runtime.mjs'`],
    ['/host/client.mjs', `export { hydrateRoot } from './runtime.mjs'`],
    ['/host/jsx.mjs', `import { JSX } from './runtime.mjs'; export const { jsx, jsxs, Fragment } = JSX`],
  ])
}

/** @param {string[]} directories */
async function startRemote(directories) {
  const registryServer = await RegistryServer.listen({ host, port: 0 })
  const service = 'rsc.browser-test'
  const rpc = { service, registry: registryServer.address }
  const processEntry = fork(fileURLToPath(rendererEntry), [JSON.stringify({ directories, rpc })], {
    execArgv: ['--conditions=react-server'],
  })
  const timeout = AbortSignal.timeout(5_000)
  const exited = once(processEntry, 'exit')
  /** @type {import('@ainess/registry-client').RegistryClient | undefined} */
  let registry
  /** @type {import('@ainess/micro').MicroClient | undefined} */
  let micro

  async function close() {
    try {
      await micro?.close()
      if (processEntry.connected) {
        processEntry.send('stop')
        const [code] = await Promise.race([exited, once(processEntry, 'close', { signal: AbortSignal.timeout(5_000) })])
        assert.equal(code, 0)
      }
    } finally {
      if (processEntry.exitCode === null && processEntry.signalCode === null) {
        processEntry.kill()
        await exited.catch(() => {})
      }
      await registry?.close()
      await registryServer.close()
    }
  }

  try {
    const [message] = await Promise.race([once(processEntry, 'message', { signal: timeout }), exited])
    assert.equal(message, 'ready')
    registry = await RegistryClient.connect(registryServer.address)
    micro = createMicroClient({ discovery: registry.discovery })
    return {
      renderer: createMicroRscRenderer(micro, { service }),
      functions: createMicroRscFunctionInvoker(micro, { service }),
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** @param {import('@ainess/rsc').RscRenderStream} stream @param {Uint8Array[]} captured */
async function* capture(stream, captured) {
  for await (const bytes of stream.flight) {
    captured.push(bytes)
    yield bytes
  }
}

/** @param {import('react').ReactNode[]} views */
async function toHtml(views) {
  const output = new PassThrough()
  const page = text(output)
  const render = renderToPipeableStream(createElement('main', null, ...views), {
    onAllReady() { render.pipe(output) },
    onError(error) { output.destroy(/** @type {Error} */ (error)) },
  })
  return await page
}

/**
 * @param {import('@ainess/rsc').RscRenderer} renderer
 * @param {import('@ainess/rsc').RscFunctionInvoker} functions
 * @param {{ manifest: import('@ainess/rsc/manifest').RscManifest, directory: string }[]} artifacts
 * @param {Map<string, string>} assets
 * @param {{ complete: { releasePath: string }, cancel: { releasePath: string, startedPath: string, abortedPath: string } }} streaming
 */
async function startHost(renderer, functions, artifacts, assets, streaming) {
  const ssrBuilds = await Promise.all(artifacts.map(({ directory }) => loadRscSsrBuild(directory)))
  const clientLoader = createRscClientModuleLoader(ssrBuilds.filter(build => build !== undefined))
  const publicBuilds = artifacts.map(({ manifest }) => ({
    moduleId: manifest.moduleId,
    buildId: manifest.buildId,
    browser: `/assets/${manifest.moduleId}/${manifest.buildId}/${manifest.targets.browser}`,
  }))
  const styles = artifacts.flatMap(({ manifest }) => (manifest.styles ?? [])
    .map(file => `<link rel="stylesheet" href="/assets/${manifest.moduleId}/${manifest.buildId}/${file}">`))
  const imports = JSON.stringify({ imports: {
    react: '/host/react.mjs',
    'react-dom': '/host/react-dom.mjs',
    'react-dom/client': '/host/client.mjs',
    'react/jsx-runtime': '/host/jsx.mjs',
  } })
  let publicOrigin = ''
  let markActionStarted = () => {}
  const actionStarted = new Promise(resolve => { markActionStarted = () => resolve(undefined) })
  const app = defineApp({
    plugins: {
      http: use(http),
      pages: use({
        inject: ['http'],
        /** @param {import('@deepseek-ai/cordis').Context} ctx */
        apply(ctx) {
          for (const { manifest, directory } of artifacts) {
            ctx.http.route('GET', `/assets/${manifest.moduleId}/${manifest.buildId}/*`,
              createRscAssetHandler(directory, manifest))
          }
          for (const [path, source] of assets) {
            ctx.http.route('GET', path, request => {
              request.type = 'text/javascript'
              request.body = source
            })
          }
          ctx.http.route('GET', '/favicon.ico', request => { request.status = 204 })
          ctx.http.route('POST', '/actions', createRscFunctionHandler(functions, {
            authorize(request) {
              if (request.get('origin') !== publicOrigin) request.throw(403)
              return { viewer: 'member' }
            },
          }))
          ctx.http.route('POST', '/paused-action', async request => {
            const signal = getHttpRequestSignal()
            assert.ok(signal)
            await text(request.req)
            markActionStarted()
            await once(signal, 'abort')
          })
          ctx.http.route('GET', '/paused-action-started', async request => {
            await actionStarted
            request.status = 204
          })
          const { moduleId, buildId } = artifacts[0].manifest
          for (const [path, input] of Object.entries(streaming)) {
            ctx.http.route('GET', `/stream/${path}`, createRscFlightHandler(renderer, () => ({
              target: { moduleId, buildId, entryId: 'streaming' }, input, context: { marker: contextMarker },
            })))
          }
          ctx.http.route('GET', '/', async request => {
            const cancellation = new AbortController()
            const requestSignal = getHttpRequestSignal()
            const signal = requestSignal ? AbortSignal.any([requestSignal, cancellation.signal]) : cancellation.signal
            /** @type {import('@ainess/rsc').RscRenderStream[]} */
            const active = []
            const decode = createRscSsrDecoder(clientLoader)
            const tasks = definitions.map(async ({ moduleId, buildId, title, initial }) => {
              const stream = await renderer.render({
                target: { moduleId, buildId, entryId: 'listing' }, input: { title, initial }, context: null, signal,
              })
              active.push(stream)
              /** @type {Uint8Array[]} */
              const captured = []
              return { view: await decode(capture(stream, captured)), captured }
            })
            try {
              const results = await Promise.all(tasks)
              const html = await toHtml(results.map(({ view }) => view))
              const streams = results.map(({ captured }) => Buffer.concat(captured).toString('base64'))
              const initial = JSON.stringify({ builds: publicBuilds, streams, mode })
              request.type = 'html'
              request.body = `<!doctype html><html><head>${styles.join('')}</head><body><div id="root">${html}</div>
                <script type="importmap">${imports}</script>
                <script id="initial-flight" type="application/json">${initial}</script>
                <script type="module" src="/host/hydrate.mjs"></script></body></html>`
            } finally {
              cancellation.abort()
              await Promise.allSettled(tasks)
              await Promise.all(active.map(stream => stream.close()))
            }
          })
        },
      }),
    },
    entries: { listener: use(httpListener, { host, port: 0 }) },
  })
  const running = await app.start({ signal: AbortSignal.timeout(5_000) })
  const address = running.ctx.http.address()
  assert.ok(address)
  publicOrigin = `http://${host}:${address.port}`
  return { stop: running.stop, url: publicOrigin }
}

/** @param {ReadableStreamDefaultReader<Uint8Array>} reader @param {TextDecoder} decoder */
async function readShell(reader, decoder) {
  let early = ''
  while (!early.includes('stream shell')) {
    const part = await reader.read()
    assert.equal(part.done, false, 'Flight ended before sending the shell')
    early += decoder.decode(part.value, { stream: true })
  }
  assert.doesNotMatch(early, /late server segment/)
  return early
}

/** @param {string} url @param {string} releasePath */
async function verifyStreaming(url, releasePath) {
  const signal = AbortSignal.timeout(5_000)
  const response = await fetch(`${url}/stream/complete`, { signal })
  assert.ok(response.ok)
  assert.match(response.headers.get('content-type') ?? '', /^text\/x-component/)
  assert.ok(response.body)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  try {
    const early = await readShell(reader, decoder)
    await writeFile(releasePath, '')
    let late = ''
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      late += decoder.decode(part.value, { stream: true })
    }
    late += decoder.decode()
    assert.match(late, /late server segment/)
    assert.equal((early + late).includes(contextMarker), false, 'Raw Flight exposed the unused request context')
  } finally {
    await writeFile(releasePath, '')
    await reader.cancel()
  }
}

/** @param {string} url @param {{ startedPath: string, abortedPath: string }} files */
async function verifyCancellation(url, { startedPath, abortedPath }) {
  const caller = new AbortController()
  const deadline = AbortSignal.timeout(5_000)
  const response = await fetch(`${url}/stream/cancel`, { signal: AbortSignal.any([caller.signal, deadline]) })
  assert.ok(response.ok)
  assert.ok(response.body)
  const reader = response.body.getReader()
  try {
    await readShell(reader, new TextDecoder())
    while (!existsSync(startedPath)) await delay(10, undefined, { signal: deadline })
    caller.abort()
    while (!existsSync(abortedPath)) await delay(10, undefined, { signal: deadline })
  } finally {
    caller.abort()
    await reader.cancel().catch(() => {})
  }
}

test('independent RSC builds hydrate and invoke Server Functions with Worker and Micro', { timeout: 45_000 }, async t => {
  const configured = process.env.AINESS_TEST_CHROMIUM_EXECUTABLE
  const executablePath = configured ?? [
    chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find(path => existsSync(path))
  if (executablePath) assert.ok(existsSync(executablePath), `Chromium executable does not exist at ${executablePath}`)
  let browser
  try {
    browser = await chromium.launch({ executablePath, headless: true })
  } catch (error) {
    if (executablePath || !(error instanceof Error) || !error.message.includes("Executable doesn't exist")) throw error
    return t.skip('Install Playwright Chromium or set AINESS_TEST_CHROMIUM_EXECUTABLE')
  }
  t.after(() => browser.close())

  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-browser-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await symlink(join(packageRoot, 'node_modules'), join(directory, 'node_modules'), 'junction')
  const artifacts = await Promise.all(definitions.map(async ({ moduleId, buildId, title, color }) => {
    const outputDir = join(directory, moduleId)
    const root = join(directory, `source-${moduleId}`)
    await cp(sourceRoot, root, { recursive: true })
    await writeFile(join(root, 'release.js'), `export const release = ${JSON.stringify(title)}`)
    await writeFile(join(root, 'release.module.css'), `.accent { color: ${color} }`)
    const manifest = await buildRscModule({
      root, outputDir, moduleId, buildId,
      entries: { listing: { source: './page.jsx' }, streaming: { source: './streaming.jsx' } },
    })
    return { manifest, directory: outputDir }
  }))
  assert.equal(artifacts[0].manifest.functions?.length, 1)
  assert.deepEqual(artifacts[0].manifest.functions, artifacts[1].manifest.functions)
  const directories = artifacts.map(({ directory }) => directory)
  const assets = await buildBrowserAssets()
  for (const transport of ['Worker', 'Micro']) {
    await t.test(transport, async () => {
      const streaming = {
        complete: { releasePath: join(directory, `release-${transport}`) },
        cancel: {
          releasePath: join(directory, `unreleased-${transport}`),
          startedPath: join(directory, `started-${transport}`),
          abortedPath: join(directory, `aborted-${transport}`),
        },
      }
      const worker = transport === 'Worker' ? await startRscWorker(rendererEntry, {
        workerData: { directories }, signal: AbortSignal.timeout(5_000),
      }) : undefined
      const { renderer, functions, close } = worker
        ? { renderer: worker, functions: worker.functions, close: worker.close }
        : await startRemote(directories)
      try {
        assert.ok(functions)
        const app = await startHost(renderer, functions, artifacts, assets, streaming)
        try {
          const page = await browser.newPage()
          try {
            /** @type {string[]} */
            const errors = []
            /** @type {string[]} */
            const requested = []
            page.on('pageerror', error => errors.push(error.message))
            page.on('console', message => {
              if (message.type() === 'error') errors.push(`${message.location().url}: ${message.text()}`)
            })
            page.on('request', request => requested.push(request.url()))
            const response = await page.goto(app.url)
            assert.ok(response)
            assert.ok(response.ok())
            const html = await response.text()
            assert.match(html, /<h1>Catalog<\/h1>.*client button label <!-- -->3<\/button>/s)
            assert.match(html, /<h1>Orders<\/h1>.*client button label <!-- -->7<\/button>/s)
            const rootEnd = html.indexOf('</main></div>')
            assert.ok(rootEnd >= 0, 'server-rendered markup must close before the scripts')
            assert.doesNotMatch(html.slice(0, rootEnd), /<script\b/i)
            const scripts = [...html.matchAll(/<script\s+(?:id|type)="([^"]+)"/g)].map(match => match[1])
            assert.deepEqual(scripts, ['importmap', 'initial-flight', 'module'])
            assert.ok(html.indexOf('</body>') > html.lastIndexOf('</script>'))
            await page.locator('html[data-rsc-hydrated="true"]').waitFor({ timeout: 5_000 })
            const buildMode = process.env.NODE_ENV ?? 'development'
            assert.equal(await page.locator('small').first().textContent(), buildMode)

            const catalog = page.getByRole('button', { name: 'client button label 3' })
            const orders = page.getByRole('button', { name: 'client button label 7' })
            await catalog.click()
            await page.getByRole('button', { name: 'client button label 4' }).waitFor()
            assert.equal(await orders.count(), 1)
            await orders.click()
            await page.getByRole('button', { name: 'client button label 8' }).waitFor()

            const catalogForm = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Catalog' }) })
            const ordersForm = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Orders' }) })
            await catalogForm.getByLabel('Title').fill('new title')
            await ordersForm.getByLabel('Title').fill('new order')
            await catalogForm.getByRole('button', { name: 'Save' }).click()
            await ordersForm.getByRole('button', { name: 'Save' }).click()
            await catalogForm.getByText('Catalog saved new title for member').waitFor()
            await ordersForm.getByText('Orders saved new order for member').waitFor()

            if (transport === 'Worker') {
              const originalReason = await page.evaluate(async () => {
                const entry = '/host/hydrate.mjs'
                /** @type {typeof import('@ainess/rsc/flight/browser')} */
                const { createRscHttpFunctionTransport } = await import(entry)
                const caller = new AbortController()
                const reason = new Error('browser cancelled this action')
                const result = createRscHttpFunctionTransport('/paused-action')({
                  reference: 'catalog/catalog-1/fixture', body: '[]', signal: caller.signal,
                }).then(() => false, error => error === reason)
                await fetch('/paused-action-started', { signal: AbortSignal.timeout(5_000) })
                caller.abort(reason)
                return await result
              })
              assert.equal(originalReason, true)
            }

            assert.equal(await page.getByRole('button', { name: 'client button label 4' }).evaluate(button =>
              getComputedStyle(button).fontWeight), '700')
            assert.equal(await catalogForm.locator('.counter').evaluate(button => getComputedStyle(button).color),
              'rgb(255, 0, 0)')
            assert.equal(await ordersForm.locator('.counter').evaluate(button => getComputedStyle(button).color),
              'rgb(0, 0, 255)')
            assert.ok(requested.some(url => url.includes('/assets/catalog/catalog-1/')))
            assert.ok(requested.some(url => url.includes('/assets/orders/orders-2/')))
            assert.ok(requested.every(url => url.startsWith(`${app.url}/`)))
            assert.equal(await page.evaluate(() => Object.hasOwn(globalThis, '__webpack_require__')), false)
            assert.deepEqual(errors, [])
          } finally {
            await page.close()
          }
          await verifyStreaming(app.url, streaming.complete.releasePath)
          await verifyCancellation(app.url, streaming.cancel)
          const functionId = artifacts[0].manifest.functions?.[0]
          const denied = await fetch(`${app.url}/actions`, {
            method: 'POST', headers: { 'x-ainess-rsc-function': `catalog/catalog-1/${functionId}` }, body: '[]',
          })
          assert.equal(denied.status, 403)
          const stale = await fetch(`${app.url}/actions`, {
            method: 'POST',
            headers: { origin: app.url, 'x-ainess-rsc-function': `catalog/orders-2/${functionId}` }, body: '[]',
          })
          assert.equal(stale.status, 404)
        } finally {
          await app.stop()
        }
      } finally {
        await close()
      }
    })
  }
})
