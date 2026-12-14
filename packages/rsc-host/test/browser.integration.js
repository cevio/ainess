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
import { createElement } from 'react'
import { checkNavigation } from './navigation-requests.js'

const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const sourceRoot = fileURLToPath(new URL('./fixtures/module/', import.meta.url))
const rendererEntry = new URL('./fixtures/renderer.mjs', import.meta.url)
const host = '127.0.0.1'
const runtimeOrigin = 'https://host-runtime.test'
const moduleId = 'preview'
const releases = [{ buildId: 'v1', name: 'First release' }, { buildId: 'v2', name: 'Second release' }]
const importMap = { imports: {
  react: '/host/react.js',
  'react-dom': '/host/react-dom.js',
  'react-dom/client': '/host/client.js',
  'react/jsx-runtime': '/host/jsx.js',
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
    ['/host/runtime.js', runtime.outputFiles[0].text],
    ['/host/hydrate.js', browserEntry.outputFiles[0].text],
    ['/host/react.js', `import { React } from './runtime.js'
      export default React
      export const { createElement, Fragment, startTransition, Suspense, useActionState, useEffect, useState } = React`],
    ['/host/react-dom.js', `export { ReactDOM as default } from './runtime.js'`],
    ['/host/client.js', `export { hydrateRoot } from './runtime.js'`],
    ['/host/jsx.js', `import { JSX } from './runtime.js'; export const { jsx, jsxs, Fragment } = JSX`],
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
    plugins: [
      use(http),
      use({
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
            pages: ['/', '/compare', '/sidebar', '/article'].map(path => ({
              path,
              layout: path === '/article' ? views => createElement('article', null, views) : undefined,
              clientEntry: path === '/' || path === '/compare' ? runtimeOrigin + '/host/hydrate.js' : '/host/hydrate.js',
              importMap,
              resolve(request) {
                if (path === '/sidebar' || path === '/article') {
                  const target = request.query.build === 'v2' ? releases[1] : releases[0]
                  const slots = request.query.peer ? releases : [target]
                  return { lang: path === '/article' ? 'fr' : 'en', slots: slots.map(({ buildId, name }) => ({
                    target: { moduleId, buildId, entryId: 'preview' },
                    input: { title: name, sidebar: buildId },
                    context: null,
                  })) }
                }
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
    ],
    entries: [use(httpListener, { host, port: 0 })],
  })
  const running = await app.start({ signal: AbortSignal.timeout(5_000) })
  const address = running.ctx.http.address()
  assert.ok(address)
  origin = `http://${host}:${address.port}`
  return { origin, stop: running.stop }
}

/** @param {import('playwright-core').Browser} browser @param {string} origin @param {string} buildId */
async function openSidebar(browser, origin, buildId) {
  const page = await browser.newPage()
  page.setDefaultTimeout(5_000)
  await page.addInitScript(() => {
    window.sampleSidebar = () => {
      const visible = [...document.querySelectorAll('aside[data-sidebar]')].filter(node =>
        node.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
      const sidebar = visible.at(-1)
      if (!sidebar) return { view: '', style: '', position: '', width: 0 }
      const computed = getComputedStyle(sidebar)
      return {
        view: sidebar.getAttribute('data-sidebar') ?? '',
        style: computed.getPropertyValue('--preview-build').trim(),
        position: computed.position,
        width: sidebar.getBoundingClientRect().width,
      }
    }
  })
  await page.goto(`${origin}/sidebar?build=${buildId}`)
  await page.locator('form[data-hydrated="true"]').waitFor()
  return page
}

/** @param {import('playwright-core').Page} page @param {number} count */
async function waitForPaints(page, count) {
  await page.evaluate(async count => {
    for (let i = 0; i < count; i++) await new Promise(resolve => requestAnimationFrame(resolve))
  }, count)
}

/**
 * @param {import('node:test').TestContext} t
 * @param {import('playwright-core').Browser} browser
 * @param {string} origin
 * @param {string} cssUrl
 */
async function checkSidebarFrames(t, browser, origin, cssUrl) {
  const direct = await openSidebar(browser, origin, 'v2')
  const expected = await direct.evaluate(() => window.sampleSidebar())
  await direct.close()
  assert.deepEqual(expected, { view: 'v2', style: 'v2', position: 'fixed', width: 256 })
  for (const [method, delayed, target = '/sidebar?build=v2'] of [
    ['navigate', 'CSS'], ['navigate', 'React commit'],
    ['refreshSlot', 'CSS'], ['refreshSlot', 'React commit'],
    ['navigate', 'React commit', '/article?build=v2'],
    ['navigate', 'React commit', '/sidebar?build=v2&peer=1'],
  ]) {
    await t.test(`cold ${method} to ${target} with delayed ${delayed}`, async subtest => {
      const page = await openSidebar(browser, origin, 'v1')
      subtest.after(() => page.close())
      const before = await page.evaluate(() => performance.timeOrigin)
      const draft = page.getByRole('region', { name: releases[0].name }).getByLabel('Title')
      if (target.includes('peer')) await draft.fill('preserve this edit')
      let resumeCss = () => {}
      const cssGate = new Promise(resolve => { resumeCss = () => resolve(undefined) })
      if (delayed === 'CSS') {
        await page.route(cssUrl, async route => {
          await cssGate
          await route.continue()
        })
      }
      const cssRequested = page.waitForRequest(cssUrl)
      const flight = page.waitForResponse(origin + target)
      await page.evaluate(({ method, delayed, release, target }) => {
        if (delayed === 'React commit') {
          // Let the Flight and CSS finish, but suspend the target component in React.
          let resume = () => {}
          /** @type {Promise<void>} */
          const ready = new Promise(resolve => { resume = resolve })
          window.holdEditor = { release, ready, resume, rendered: false }
        }
        window.sidebarFrames = []
        function sample() {
          window.sidebarFrames.push(window.sampleSidebar())
          requestAnimationFrame(sample)
        }
        sample()
        window.sidebarNavigation = method === 'navigate'
          ? window.rscHost.navigate(target)
          : window.rscHost.refreshSlot(0, target)
      }, { method, delayed, release: releases[1].name, target })
      try {
        const response = await flight
        assert.match(response.headers()['content-type'], /^application\/vnd\.ainess\.rsc-navigation\.v1/)
        assert.equal(response.request().headers()['x-ainess-rsc-slot'], method === 'refreshSlot' ? '0' : undefined)
        // Older Chromium can leave the DevTools completion event pending for a consumed fetch.
        await page.waitForFunction(url => performance.getEntriesByName(url, 'resource').some(entry =>
          entry instanceof PerformanceResourceTiming && entry.initiatorType === 'fetch' && entry.decodedBodySize > 0),
        response.url())
        await cssRequested
        if (delayed === 'React commit') {
          await page.waitForFunction(async url => {
            // Delivery must be able to finish while React is still suspended.
            await window.sidebarNavigation
            return window.holdEditor?.rendered && Array.from(document.styleSheets).some(sheet => sheet.href === url)
          }, cssUrl)
        }
        await waitForPaints(page, 12)
      } finally {
        resumeCss()
        await page.evaluate(() => {
          window.holdEditor?.resume()
          delete window.holdEditor
        })
      }
      await page.evaluate(() => window.sidebarNavigation)
      await page.waitForFunction(() => {
        const { view, style } = window.sampleSidebar()
        return view === 'v2' && style === 'v2'
      })
      await waitForPaints(page, 3)
      const frames = await page.evaluate(() => window.sidebarFrames)
      assert.equal(await page.evaluate(() => performance.timeOrigin), before)
      assert.equal(await page.evaluate(() => document.documentElement.lang), target.startsWith('/article') ? 'fr' : 'en')
      if (target.includes('peer')) assert.equal(await draft.inputValue(), 'preserve this edit')
      assert.equal(frames[0].view, 'v1')
      assert.deepEqual(frames.at(-1), expected)
      const firstTarget = frames.findIndex(frame => frame.view === 'v2')
      const invalid = frames.filter(({ view, style, position, width }, index) =>
        view !== (index < firstTarget ? 'v1' : 'v2') || style !== view || position !== 'fixed' || width !== 256)
      subtest.diagnostic(`${invalid.length} mismatched or blank frames out of ${frames.length}`)
      assert.equal(invalid.length, 0, JSON.stringify(invalid[0]))
    })
  }
}

/** @param {import('node:test').TestContext} t */
async function launchBrowser(t) {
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
  return browser
}

test('production navigation loads only the new page scripts', { timeout: 120_000 }, async t => {
  const browser = await launchBrowser(t)
  if (browser) await checkNavigation(t, browser)
})

test('the public host renders independent builds on one page and invokes their forms', { timeout: 45_000 }, async t => {
  const browser = await launchBrowser(t)
  if (!browser) return

  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-host-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await symlink(join(packageRoot, 'node_modules'), join(directory, 'node_modules'), 'junction')
  const published = await Promise.all(releases.map(async ({ buildId, name }) => {
    const root = join(directory, `source-${buildId}`)
    const outputDir = join(directory, `published-${buildId}`)
    await cp(sourceRoot, root, { recursive: true })
    await appendFile(join(root, 'editor.css'), `\n:root { --preview-build: ${buildId}; --loaded-${buildId}: yes; }\n`)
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

  await t.test('navigation applies styles on the frame that presents the corresponding view', async subtest => {
    const app = await startApplication(await openWorkers(subtest, dirs), assets)
    const css = published[1].manifest.styles?.[0]
    assert.ok(css)
    try {
      await checkSidebarFrames(subtest, browser, app.origin, `${app.origin}/assets/${moduleId}/v2/${css}`)
    } finally {
      await app.stop()
    }
  })

  for (const [transport, openBuilds, legacyBrowser] of /** @type {const} */ ([
    ['Worker', openWorkers, false], ['Micro', openMicro, false],
    ['Worker without AbortSignal.any or moveBefore', openWorkers, true],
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
      if (legacyBrowser) await page.addInitScript(() => {
        Reflect.deleteProperty(AbortSignal, 'any')
        Reflect.deleteProperty(Element.prototype, 'moveBefore')
      })
      const fetchedStyles = new Set()
      await page.route(app.origin + '/assets/**/*.css', async route => {
        const url = route.request().url()
        if (fetchedStyles.has(url)) await waitForPaints(page, 12)
        fetchedStyles.add(url)
        const response = await route.fetch()
        await route.fulfill({ response, headers: { ...response.headers(), 'cache-control': 'no-store' } })
      })
      await page.route(runtimeOrigin + '/**', route => {
        const path = new URL(route.request().url()).pathname
        const body = path === '/host/hydrate.js' ? assets.get(path) : undefined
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
      if (legacyBrowser) {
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
      for (const { manifest: { buildId, targets } } of published) {
        assert.ok(requested.includes(`${app.origin}/assets/${moduleId}/${buildId}/${targets.browser}`))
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
      const capture = await page.evaluateHandle(releases => {
        const links = () => [...document.head.querySelectorAll('link[data-ainess-rsc-style]')]
          .filter(link => link instanceof HTMLLinkElement)
        const initial = links().map(link => ({ link, sheet: link.sheet }))
        const native = typeof document.head.moveBefore === 'function'
        let count = 0
        let invalid = 0
        let frame = 0
        function sample() {
          // Either slot may arrive first. Check the cascade of the slots visible on this frame.
          const visible = [...document.querySelectorAll('section')].filter(section => section.checkVisibility())
          const builds = visible.map(section => releases.find(r => r.name === section.getAttribute('aria-label'))?.buildId)
          const style = getComputedStyle(document.documentElement)
          count++
          if (!builds.length || builds.some(id => !style.getPropertyValue('--loaded-' + id).trim()) ||
            style.getPropertyValue('--preview-build').trim() !== builds.at(-1)) invalid++
          frame = requestAnimationFrame(sample)
        }
        sample()
        return () => {
          cancelAnimationFrame(frame)
          const final = links()
          const retained = initial.reverse().every(({ link, sheet }, i) => final[i] === link && link.sheet === sheet)
          return { count, invalid, native, retained, links: final.length }
        }
      }, releases)
      await page.evaluate(async () => {
        await window.rscHost.navigate('/compare?label=Compare')
      })
      await page.getByText('Compare Second release').waitFor()
      await page.getByText('Compare First release').waitFor()
      await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--loaded-v2').trim())
      await waitForPaints(page, 3)
      const reversal = await capture.evaluate(finish => finish())
      await capture.dispose()
      const requests = requested.filter(url => url.endsWith('.css'))
      subtest.diagnostic(`Reversal: ${reversal.invalid}/${reversal.count} invalid frames, ${requests.length} CSS requests`)
      assert.equal(reversal.invalid, 0)
      assert.equal(reversal.links, 2)
      if (legacyBrowser) assert.equal(reversal.native, false)
      if (reversal.native && Number.parseInt(browser.version()) >= 154) {
        assert.ok(reversal.retained)
        assert.equal(requests.length, 2)
      } else {
        assert.equal(requests.length, 3)
        assert.ok(requests[2].includes('/v2/'))
      }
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
      if (legacyBrowser) {
        await page.evaluate(() => window.rscHost.unmount())
        assert.equal(await page.locator('#ainess-rsc-root').textContent(), '')
      }
    })
  }
})
