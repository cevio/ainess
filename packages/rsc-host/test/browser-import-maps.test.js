import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

/** @param {import('node:test').TestContext} t */
async function openPage(t) {
  const executablePath = process.env.AINESS_TEST_CHROMIUM_EXECUTABLE ?? [
    chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find(existsSync)
  if (!executablePath) return t.skip('Install Chromium to verify browser import maps')
  const browser = await chromium.launch({ executablePath, headless: true })
  t.after(() => browser.close())
  return browser.newPage()
}

test('navigation adds target-relative import maps to the live document without rebinding existing names', async t => {
  const page = await openPage(t)
  if (!page) return
  const compiled = await build({
    absWorkingDir: fileURLToPath(new URL('../', import.meta.url)),
    entryPoints: ['./dist/browser-import-maps.js'], bundle: true, platform: 'browser', format: 'esm', write: false,
  })
  const origin = 'https://importmaps.test'
  const scripts = new Map([
    ['/helper.js', compiled.outputFiles[0].text],
    ['/new/build/component.js', "import value from 'view-data'; export default target => { target.textContent = value }"],
    ['/new/runtime/value.js', "export default 'new build'"],
    ['/old/shared.js', "export default 'original shared module'"],
  ])
  await page.route(origin + '/**', route => {
    const { pathname } = new URL(route.request().url())
    if (pathname !== '/old/page') {
      const body = scripts.get(pathname)
      return route.fulfill({ status: body ? 200 : 404, contentType: 'text/javascript', body: body ?? '' })
    }
    return route.fulfill({
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': "script-src 'self' 'nonce-document'" },
      body: '<script type="importmap" id="ainess-rsc-importmap" nonce="document">' +
        '{"imports":{"shared":"./shared.js"},"scopes":{"./build/":{"view-data":"./old.js"}}}</script>',
    })
  })
  await page.goto(origin + '/old/page')
  const result = await page.evaluate(async helperUrl => {
    /** @type {typeof import('../dist/browser-import-maps.js')} */
    const { createRscNavigationImportMaps } = await import(helperUrl)
    const update = createRscNavigationImportMaps(document)
    const target = new URL('/new/page', location.href)
    update({ imports: { shared: '../old/shared.js', './alias.js': new URL('./build/component.js', target).href },
      scopes: { './build/': { 'view-data': './runtime/value.js' } } }, target)
    const alias = '/new/alias.js'
    const shared = 'shared'
    const view = document.createElement('main')
    document.body.append(view)
    const render = (await import(alias)).default
    render(view)
    const sharedValue = (await import(shared)).default
    const maps = () => [...document.querySelectorAll('script[type="importmap"]')]
    const added = /** @type {HTMLScriptElement} */ (maps()[1])
    const conflicts = []
    for (const candidate of [
      { imports: { unused: './unused.js', shared: './different.js' } },
      { scopes: { '../new/build/': { 'view-data': './different.js' } } },
    ]) {
      try {
        createRscNavigationImportMaps(document)(candidate, target)
      } catch (error) {
        conflicts.push(String(error))
      }
    }
    const malformed = []
    for (const candidate of [null, [], { imports: { invalid: 42 } }]) {
      try { update(candidate, target) } catch (error) { malformed.push(String(error)) }
    }
    update({ scopes: { '/new/build/': { 'view-data': '/new/runtime/value.js' } } }, target)
    return { rendered: view.textContent, sharedValue, conflicts, malformed, count: maps().length,
      nonce: added.nonce, added: JSON.parse(added.textContent ?? '') }
  }, origin + '/helper.js')
  assert.equal(result.rendered, 'new build')
  assert.equal(result.sharedValue, 'original shared module')
  assert.deepEqual(result.added, {
    imports: { [origin + '/new/alias.js']: origin + '/new/build/component.js' },
    scopes: { [origin + '/new/build/']: { 'view-data': origin + '/new/runtime/value.js' } },
  })
  assert.equal(result.conflicts.length, 2)
  assert.equal(result.malformed.length, 3)
  assert.equal(result.nonce, 'document')
  assert.equal(result.count, 2)
})

test('a corrected import map hydrates with no caller signal or native AbortSignal.any', {
  timeout: 10_000,
}, async t => {
  const page = await openPage(t)
  if (!page) return
  await page.addInitScript(() => { Reflect.deleteProperty(AbortSignal, 'any') })
  const compiled = await build({
    stdin: { contents: "export { hydrateRscHostPage } from '@ainess/rsc-host/browser'; " +
      "export { useEffect } from 'react'", resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
    bundle: true, platform: 'browser', format: 'esm', write: false,
  })
  const origin = 'https://hydrate.test'
  const payload = {
    mode: 'production',
    builds: [{ moduleId: 'widgets', buildId: 'v1', url: '/widgets.js' }],
    streams: [Buffer.from('1:I["widgets/v1/widget",[],"Widget",1]\n0:["$","$L1",null,{}]\n').toString('base64')],
  }
  const scripts = new Map([
    ['/runtime.js', compiled.outputFiles[0].text],
    ['/widgets.js', `import label from 'widget-label'
      import { useEffect } from '/runtime.js'
      function Widget() {
        useEffect(() => {
          document.body.dataset.widget = 'mounted'
          document.dispatchEvent(new Event('widget-mounted'))
          return () => { document.body.dataset.widget += ' unmounted' }
        }, [])
        return label
      }
      export const clientModules = { widget: () => ({ Widget }) }`],
    ['/label.js', "export default 'ready'"],
  ])
  /** @type {string[]} */ const requests = []
  await page.route(origin + '/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', body:
      '<script id="ainess-rsc-importmap" type="importmap">{"imports":{"unused":"bare-target"}}</script>' +
      '<div id="ainess-rsc-root"><!--$-->ready<!--/$--></div>' +
      `<script id="ainess-rsc-page" type="application/json">${JSON.stringify(payload)}</script>`,
    })
    if (path === '/widgets.js' || path === '/label.js') requests.push(path)
    const body = scripts.get(path)
    return route.fulfill({ status: body ? 200 : 404, contentType: 'text/javascript', body })
  })
  await page.goto(origin)
  const runtime = origin + '/runtime.js'
  const error = await page.evaluate(async url => {
    /** @type {typeof import('@ainess/rsc-host/browser')} */
    const { hydrateRscHostPage } = await import(url)
    return hydrateRscHostPage().then(root => { root.unmount(); return '' }, String)
  }, runtime)
  assert.match(error, /Invalid RSC host import map binding for unused/)
  await page.waitForLoadState('networkidle')
  assert.deepEqual(requests, [])

  const result = await page.evaluate(async url => {
    /** @type {typeof import('@ainess/rsc-host/browser')} */
    const { hydrateRscHostPage } = await import(url)
    const corrected = document.createElement('script')
    corrected.id = 'ainess-rsc-importmap'
    corrected.type = 'importmap'
    corrected.textContent = JSON.stringify({ imports: { 'widget-label': '/label.js' } })
    document.getElementById(corrected.id)?.replaceWith(corrected)
    const mounted = new Promise(resolve => document.addEventListener('widget-mounted', resolve, { once: true }))
    /** @type {string[]} */ const errors = []
    const root = await hydrateRscHostPage({ onRecoverableError: error => errors.push(String(error)) })
    await mounted
    const text = document.getElementById('ainess-rsc-root')?.textContent
    root.unmount()
    return { text, lifecycle: document.body.dataset.widget, errors }
  }, runtime)
  assert.deepEqual(result, { text: 'ready', lifecycle: 'mounted unmounted', errors: [] })
  assert.deepEqual(requests, ['/widgets.js', '/label.js'])
})

test('failed hydration cancels actions started during layout preparation', { timeout: 10_000 }, async t => {
  const page = await openPage(t)
  if (!page) return
  await page.addInitScript(() => { Reflect.deleteProperty(AbortSignal, 'any') })
  const compiled = await build({
    stdin: {
      contents: "export { hydrateRscHostPage } from '@ainess/rsc-host/browser'",
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    },
    bundle: true, platform: 'browser', format: 'esm', write: false,
  })
  const origin = 'https://hydrate-failure.test'
  const flight = '1:{"id":"widgets/v1/save","bound":null}\n0:["$","main",null,{"action":"$h1"}]\n'
  const payload = { mode: 'production', builds: [], actionPath: '/action',
    streams: [Buffer.from(flight).toString('base64')] }
  let actions = 0
  await page.route(origin + '/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/runtime.js') return route.fulfill({ contentType: 'text/javascript', body: compiled.outputFiles[0].text })
    if (path === '/action') {
      actions++
      return route.fulfill({ status: 500 })
    }
    return route.fulfill({ contentType: 'text/html', body: '<div id="ainess-rsc-root"></div>' +
      `<script id="ainess-rsc-page" type="application/json">${JSON.stringify(payload)}</script>` })
  })
  await page.goto(origin)
  const result = await page.evaluate(async url => {
    /** @type {typeof import('@ainess/rsc-host/browser')} */
    const { hydrateRscHostPage } = await import(url)
    const caller = new AbortController()
    const failure = new Error('layout preparation failed')
    let action = Promise.resolve(false)
    const failed = await hydrateRscHostPage({
      signal: caller.signal,
      layout(views) {
        const view = /** @type {import('react').ReactElement<{
          children: import('react').ReactElement<{action: () => Promise<unknown>}>
        }>} */ (views[0])
        action = view.props.children.props.action().then(() => false, error => error === failure)
        throw failure
      },
    }).then(() => false, error => error === failure)
    return { failed, actionCancelled: await action, callerAborted: caller.signal.aborted }
  }, origin + '/runtime.js')
  assert.deepEqual(result, { failed: true, actionCancelled: true, callerAborted: false })
  assert.equal(actions, 0)
})
