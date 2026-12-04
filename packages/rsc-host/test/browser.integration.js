import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { createMicroClient } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { buildRscModule } from '@ainess/rsc-build'
import { mountRscHost } from '@ainess/rsc-host'
import { createMicroRscFunctionInvoker, createMicroRscRenderer } from '@ainess/rsc/micro'
import { startRscWorker } from '@ainess/rsc/worker'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const sourceRoot = fileURLToPath(new URL('./fixtures/module/', import.meta.url))
const rendererEntry = new URL('./fixtures/renderer.mjs', import.meta.url)
const host = '127.0.0.1'
const runtimeOrigin = 'https://host-runtime.test'
const moduleId = 'preview'
const releases = [{ buildId: 'v1', name: 'First release' }, { buildId: 'v2', name: 'Second release' }]
const importMap = { imports: {
  react: '/host/react.mjs',
  'react-dom': '/host/react-dom.mjs',
  'react-dom/client': '/host/client.mjs',
  'react/jsx-runtime': '/host/jsx.mjs',
} }

async function buildBrowserAssets() {
  const mode = process.env.NODE_ENV === 'production' ? 'production' : 'development'
  const options = /** @type {const} */ ({
    absWorkingDir: packageRoot,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
    target: 'es2023',
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
  })
  const [runtime, browserEntry] = await Promise.all([
    build({ ...options, stdin: { resolveDir: packageRoot, contents: `
      export { default as React } from 'react'
      export { default as ReactDOM } from 'react-dom'
      export { default as JSX } from 'react/jsx-runtime'
      export { hydrateRoot } from 'react-dom/client'
    ` } }),
    build({
      ...options,
      entryPoints: ['./test/fixtures/browser-client.mjs'],
      external: ['react', 'react-dom/*', 'react-dom'],
    }),
  ])
  return new Map([
    ['/host/observe.js', 'document.dispatchEvent(new Event("external-script"))'],
    ['/host/runtime.mjs', runtime.outputFiles[0].text],
    ['/host/hydrate.mjs', browserEntry.outputFiles[0].text],
    ['/host/react.mjs', `import { React } from './runtime.mjs'
      export default React
      export const { createElement, Fragment, startTransition, Suspense, useActionState, useEffect, useState } = React`],
    ['/host/react-dom.mjs', `export { ReactDOM as default } from './runtime.mjs'`],
    ['/host/client.mjs', `export { hydrateRoot } from './runtime.mjs'`],
    ['/host/jsx.mjs', `import { JSX } from './runtime.mjs'; export const { jsx, jsxs, Fragment } = JSX`],
  ])
}

/** @param {import('node:test').TestContext} t @param {string[]} directories */
async function openWorkers(t, directories) {
  return await Promise.all(directories.map(async directory => {
    const worker = await startRscWorker(rendererEntry, {
      workerData: { directory }, signal: AbortSignal.timeout(5_000),
    })
    t.after(() => worker.close())
    return { directory, renderer: worker, functions: worker.functions }
  }))
}

/** @param {import('node:test').TestContext} t @param {string[]} directories */
async function openMicro(t, directories) {
  const registryServer = await RegistryServer.listen({ host, port: 0 })
  /** @type {import('@ainess/registry-client').RegistryClient | undefined} */
  let registry
  /** @type {import('@ainess/micro').MicroClient | undefined} */
  let micro
  /** @type {(() => Promise<void>)[]} */
  const stopProviders = []
  t.after(async () => {
    try {
      await micro?.close()
      await Promise.all(stopProviders.map(stop => stop()))
    } finally {
      await registry?.close()
      await registryServer.close()
    }
  })

  registry = await RegistryClient.connect(registryServer.address)
  const client = micro = createMicroClient({ discovery: registry.discovery })
  return await Promise.all(directories.map(async (directory, index) => {
    const service = `rsc.host-test.${index}`
    const options = { directory, service, registry: registryServer.address }
    const child = fork(fileURLToPath(rendererEntry), [JSON.stringify(options)], {
      execArgv: ['--conditions=react-server'],
    })
    const exited = once(child, 'exit')
    stopProviders.push(async () => {
      try {
        if (child.connected) {
          const closed = once(child, 'close', { signal: AbortSignal.timeout(5_000) })
          child.send('stop')
          const [code] = await Promise.race([exited, closed])
          assert.equal(code, 0)
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill()
          await exited.catch(() => {})
        }
      }
    })
    const [message] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(5_000) }), exited,
    ])
    assert.equal(message, 'ready')
    return {
      directory,
      renderer: createMicroRscRenderer(client, { service }),
      functions: createMicroRscFunctionInvoker(client, { service }),
    }
  }))
}

/**
 * @param {import('@ainess/rsc-host').RscHostBuild[]} builds
 * @param {Awaited<ReturnType<typeof buildBrowserAssets>>} assets
 */
async function startApplication(builds, assets) {
  let origin = ''
  const app = defineApp({
    plugins: {
      http: use(http),
      web: use({
        inject: ['http'],
        /** @param {import('@deepseek-ai/cordis').Context} ctx */
        async apply(ctx) {
          for (const [path, source] of assets) {
            ctx.http.route('GET', path, request => {
              request.type = 'text/javascript'
              request.body = source
            })
          }
          ctx.http.route('GET', '/favicon.ico', request => { request.status = 204 })
          const mounted = await mountRscHost(ctx.http, {
            builds,
            assetsPath: '/assets',
            action: {
              path: '/actions',
              authorize(request) {
                if (request.get('origin') !== origin) request.throw(403)
                return { viewer: 'member' }
              },
            },
            pages: ['/', '/compare'].map(path => ({
              path,
              clientEntry: runtimeOrigin + '/host/hydrate.mjs',
              importMap,
              resolve(request) {
                return {
                  title: path === '/' ? 'Two published releases' : 'Comparison',
                  slots: (path === '/' ? releases : [...releases].reverse()).map(({ buildId, name }) => ({
                    target: { moduleId, buildId, entryId: 'preview' },
                    input: { title: `${request.query.label ?? 'Preview'} ${name}`, observe: path === '/' },
                    context: null,
                  })),
                }
              },
            })),
          })
          ctx.effect(() => () => mounted.close())
        },
      }),
    },
    entries: { listener: use(httpListener, { host, port: 0 }) },
  })
  const running = await app.start({ signal: AbortSignal.timeout(5_000) })
  const address = running.ctx.http.address()
  assert.ok(address)
  origin = `http://${host}:${address.port}`
  return { origin, stop: running.stop }
}

test('the public host renders independent builds on one page and invokes their forms', { timeout: 45_000 }, async t => {
  const configured = process.env.AINESS_TEST_CHROMIUM_EXECUTABLE
  const executablePath = configured ?? [
    chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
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

  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-host-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await symlink(join(packageRoot, 'node_modules'), join(directory, 'node_modules'), 'junction')
  const published = await Promise.all(releases.map(async ({ buildId, name }) => {
    const root = join(directory, `source-${buildId}`)
    const outputDir = join(directory, `published-${buildId}`)
    await cp(sourceRoot, root, { recursive: true })
    await appendFile(join(root, 'editor.css'), `\n:root { --preview-build: ${buildId}; }\n`)
    await appendFile(join(root, 'editor.css'), ".download-card { background-image: url('./download.css') }\n")
    await writeFile(join(root, 'download.css'), ':root { --download-applied: yes }')
    await writeFile(join(root, 'release.js'), `export const release = ${JSON.stringify(name)}\n`)
    const manifest = await buildRscModule({
      root, outputDir, moduleId, buildId, entries: { preview: { source: './page.jsx' } },
    })
    return { manifest, directory: outputDir }
  }))
  const functionId = published[0].manifest.functions?.[0]
  assert.ok(functionId)
  assert.equal(published[1].manifest.functions?.[0], functionId)
  const dirs = published.map(release => release.directory)
  const assets = await buildBrowserAssets()

  for (const [transport, openBuilds, omitAbortSignalAny] of /** @type {const} */ ([
    ['Worker', openWorkers, false], ['Micro', openMicro, false], ['Worker without AbortSignal.any', openWorkers, true],
  ])) {
    await t.test(transport, async subtest => {
      /** @type {(() => Promise<void>) | undefined} */
      let stopApplication
      /** @type {(() => Promise<void>) | undefined} */
      let closePage
      subtest.after(async () => {
        try {
          await closePage?.()
        } finally {
          await stopApplication?.()
        }
      })
      const builds = await openBuilds(subtest, dirs)
      let releaseSlow = () => {}
      const slow = new Promise(resolve => { releaseSlow = () => resolve(undefined) })
      const delayed = builds.map((registration, index) => index === 0 ? registration : {
        ...registration,
        renderer: {
          /** @param {import('@ainess/rsc').RscRenderRequest} request */
          async render(request) {
            await slow
            return registration.renderer.render(request)
          },
        },
      })
      const app = await startApplication(delayed, assets)
      stopApplication = app.stop
      const page = await browser.newPage()
      closePage = () => page.close()
      if (omitAbortSignalAny) await page.addInitScript(() => { Reflect.deleteProperty(AbortSignal, 'any') })
      await page.route(runtimeOrigin + '/**', route => {
        const path = new URL(route.request().url()).pathname
        const body = path === '/host/hydrate.mjs' ? assets.get(path) : undefined
        return route.fulfill({ status: body ? 200 : 404, body, contentType: 'text/javascript',
          headers: { 'Access-Control-Allow-Origin': '*' } })
      })
      await page.addInitScript(() => {
        document.addEventListener('external-script', () => {
          const body = document.body
          body.dataset.scriptOrder = (body.dataset.scriptOrder ?? '') + 'external '
        })
        document.addEventListener('release-script', () => {
          const body = document.body
          body.dataset.scriptOrder = (body.dataset.scriptOrder ?? '') + 'inline '
          body.dataset.scriptRuns = String(Number(body.dataset.scriptRuns ?? 0) + 1)
          body.dataset.seenHeadings = String(document.querySelectorAll('section h2').length)
        })
      })
      /** @type {string[]} */
      const requested = []
      /** @type {string[]} */
      const errors = []
      page.on('request', request => requested.push(request.url()))
      page.on('pageerror', error => errors.push(error.message))
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
      const navigation = await page.goto(app.origin, { waitUntil: 'commit', timeout: 5_000 })
      try {
        await page.locator('h2').filter({ hasText: releases[0].name }).waitFor({ state: 'attached', timeout: 5_000 })
        assert.equal(await page.locator('h2').filter({ hasText: releases[1].name }).count(), 0)
        assert.equal(await page.locator('script').count(), 0)
      } finally {
        releaseSlow()
      }
      await page.waitForLoadState('load')
      assert.ok(navigation)
      assert.ok(navigation.ok())
      if (omitAbortSignalAny) {
        await page.waitForFunction(() => Boolean(window.rscHost), undefined, { timeout: 5_000 }).catch(error => {
          if (errors.length) assert.fail(errors.join('\n'))
          throw error
        })
        const result = await page.evaluate(async () => {
          const caller = new AbortController()
          const reason = new Error('cancel the page request')
          const update = window.rscHost.navigate('/?label=Cancelled', { signal: caller.signal })
          const original = update.then(() => false, failure => failure === reason)
          caller.abort(reason)
          return { missingAny: Reflect.get(AbortSignal, 'any') === undefined, originalReason: await original }
        })
        assert.deepEqual(result, { missingAny: true, originalReason: true })
      }
      const html = await navigation.text()
      const lastSection = html.lastIndexOf('</section>')
      const sectionIds = [...html.matchAll(/<section id="([^"]+)"/g)].map(match => match[1])
      assert.equal(sectionIds.length, releases.length)
      assert.equal(new Set(sectionIds).size, releases.length, 'Independent Flight renders need distinct useId values')
      assert.match(html, /<h2>First release<\/h2>.*<h2>Second release<\/h2>/s)
      assert.ok(lastSection >= 0 && html.indexOf('<script') > lastSection)
      assert.deepEqual([...html.matchAll(/<script[^>]*\btype="([^"]+)"/g)].map(match => match[1]), [
        'importmap', 'application/json', 'module',
      ])
      assert.ok(html.lastIndexOf('</script>') < html.indexOf('</body>'))

      for (const { name } of releases) {
        const region = page.getByRole('region', { name })
        await region.locator('form[data-hydrated="true"]').waitFor({ timeout: 5_000 })
        assert.equal(await region.locator('script[data-release]').getAttribute('data-release'), name)
        assert.equal(await region.locator('script[src]').getAttribute('src'), '/host/observe.js')
        await region.getByLabel('Title').fill(`updated ${name}`)
        const submit = region.getByRole('button', { name: 'Save' })
        assert.equal(await submit.evaluate(element => getComputedStyle(element).fontWeight), '700')
        await submit.click()
        await region.getByText(`${name} saved updated ${name} for member`, { exact: true }).waitFor({ timeout: 5_000 })
      }
      for (const { buildId } of releases) {
        assert.ok(requested.some(url => url.includes(`/assets/${moduleId}/${buildId}/`) && url.endsWith('.mjs')))
        assert.ok(requested.some(url => url.includes(`/assets/${moduleId}/${buildId}/`) && url.endsWith('.css')))
      }
      assert.deepEqual(errors, [])
      assert.equal(await page.locator('body').getAttribute('data-script-runs'), String(releases.length))
      assert.equal(await page.locator('body').getAttribute('data-script-order'), 'external inline '.repeat(releases.length))
      assert.equal(await page.locator('body').getAttribute('data-seen-headings'), String(releases.length))
      const winningBuild = () => page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--preview-build').trim())
      assert.equal(await winningBuild(), 'v2')
      const downloadStyle = () => page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--download-applied').trim())
      assert.equal(await downloadStyle(), '', 'A public download must not enter the initial page cascade')

      const timeOrigin = await page.evaluate(() => performance.timeOrigin)
      /** @type {string[]} */
      const navigationResponses = []
      page.on('response', response => {
        if (new URL(response.url()).pathname === '/compare') navigationResponses.push(response.headers()['content-type'])
      })
      await page.evaluate(async () => {
        await window.rscHost.navigate('/compare?label=Compare')
      })
      await page.getByText('Compare Second release').waitFor()
      assert.equal(await page.title(), 'Comparison')
      assert.equal(await winningBuild(), 'v1', 'The target page reverses the two published stylesheets')
      assert.equal(await downloadStyle(), '', 'Navigation loads only declared stylesheets')
      assert.equal(new URL(page.url()).pathname, '/', 'The application router owns browser history')
      const retained = page.getByRole('region', { name: 'First release' })
      await retained.getByLabel('Title').fill('keep this draft')
      await page.evaluate(async () => {
        history.pushState(null, '', '/compare')
        await window.rscHost.refreshSlot(0, '/compare?label=Changed')
      })
      await page.getByText('Changed Second release').waitFor()
      assert.equal(await retained.getByLabel('Title').inputValue(), 'keep this draft')
      assert.equal(await retained.getByText('Compare First release').count(), 1)
      /** @type {string[]} */
      const refreshedActions = []
      page.on('request', request => {
        if (request.method() === 'POST') refreshedActions.push(request.headers()['x-ainess-rsc-function'])
      })
      const refreshed = page.getByRole('region', { name: 'Second release' })
      await refreshed.locator('form').evaluate(form => {
        if (!(form instanceof HTMLFormElement)) throw new Error('Missing editor form')
        const input = form.querySelector('input')
        if (!input) throw new Error('Missing title')
        input.value = 'first edit'
        form.requestSubmit()
        input.value = 'second edit'
        form.requestSubmit()
      })
      await refreshed.getByText('Second release saved second edit for member', { exact: true }).waitFor()
      assert.deepEqual(refreshedActions, Array(2).fill(`${moduleId}/v2/${functionId}`))
      assert.equal(await retained.getByLabel('Title').inputValue(), 'keep this draft')
      assert.deepEqual(navigationResponses.map(type => type.split(';')[0]), [
        'application/vnd.ainess.rsc-navigation.v1', 'application/vnd.ainess.rsc-navigation.v1',
      ])
      assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin)
      assert.equal(await page.locator('script[data-release]').count(), 0)
      assert.equal(await page.locator('body').getAttribute('data-script-runs'), String(releases.length))
      assert.deepEqual(errors, [])

      const build = published[0].manifest
      const privateFile = `${app.origin}/assets/${moduleId}/${build.buildId}/${build.targets.server}`
      const privateResponse = await fetch(privateFile)
      assert.equal(privateResponse.status, 404)
      await privateResponse.body?.cancel()
      const actions = `${app.origin}/actions`
      const denied = await fetch(actions, {
        method: 'POST', headers: { 'x-ainess-rsc-function': `${moduleId}/${build.buildId}/${functionId}` }, body: '[]',
      })
      assert.equal(denied.status, 403)
      await denied.body?.cancel()
      const stale = await fetch(actions, {
        method: 'POST', headers: { origin: app.origin, 'x-ainess-rsc-function': `${moduleId}/stale/${functionId}` },
        body: '[]',
      })
      assert.equal(stale.status, 404)
      await stale.body?.cancel()
      if (omitAbortSignalAny) {
        await page.evaluate(() => window.rscHost.unmount())
        assert.equal(await page.locator('#ainess-rsc-root').textContent(), '')
      }
    })
  }
})
