import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { buildRscModule } from '@ainess/rsc-build'
import { createRscAssetHandler, createRscFlightHandler } from '@ainess/rsc/http'
import { startRscWorker } from '@ainess/rsc/worker'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const benchmark = process.env.AINESS_RSC_BUILD_BENCHMARK === '1'
const latency = 150

/** @param {string} entry @param {number} count @param {boolean} [counter] */
function components(entry, count, counter = false) {
  const names = Array.from({ length: count }, (_, i) => entry + i)
  const files = Object.fromEntries(names.map(name => [name + '.js', `'use client'
    export default function Component${name}() {
      const label = 'item-${name}'
      return label + '|'
    }`]))
  const imports = names.map(name => `import Component${name} from './${name}.js'`)
  const children = names.map(name => `<Component${name}/>`)
  if (counter) {
    files['counter.jsx'] = `'use client'
      import { useLayoutEffect, useState } from 'react'
      export default function Counter() {
        const [value, setValue] = useState(0)
        useLayoutEffect(() => { if (value === 1) performance.mark('counted') }, [value])
        return <button id="counter" onClick={() => setValue(value + 1)}>{value}</button>
      }`
    imports.push("import Counter from './counter.jsx'")
    children.push('<Counter/>')
  }
  files[entry + '.jsx'] = `${imports.join('\n')}
    export default function Page() { return <section>${children.join('')}</section> }`
  return files
}

const shared = {
  'main.jsx': `import Title from './title.js'
    import Panel from './main-panel.jsx'
    import Pager from './pager.js'
    export default function Page() { return <section><Title/><Panel/><Pager/></section> }`,
  'other.jsx': `import Form from './other-panel.jsx'
    export default function Page() { return <Form/> }`,
  'state.js': `
    globalThis.started ??= []
    globalThis.started.push('state')
    let count = 0
    export const current = () => count
    export const increment = () => ++count`,
  'labels.js': `import { current } from './state.js'
    globalThis.started.push('labels')
    export const label = (text, count = current()) => text + ':' + count`,
  'buttons.js': `import { label } from './labels.js'
    globalThis.started.push('buttons')
    export const button = (name, count) => '[' + label(name, count) + ']'`,
  'icons.js': "export const icon = name => '(' + name + ')'",
  'title.js': `'use client'
    import { icon } from './icons.js'
    import { label } from './labels.js'
    export default function Title() { return icon(label('list-only')) }`,
  'pager.js': `'use client'
    import { button } from './buttons.js'
    export default function Pager() { return button('next') }`,
  'lazy.js': "export const message = 'lazy-only-marker'",
  ...Object.fromEntries(['main', 'other'].map(entry => [entry + '-panel.jsx', `'use client'
    import { useState } from 'react'
    import { current, increment } from './state.js'
    import { button } from './buttons.js'
    import { icon } from './icons.js'
    export default function Panel() {
      const [count, setCount] = useState(current)
      const [message, setMessage] = useState('load')
      const load = async () => setMessage((await import('./lazy.js')).message)
      return <section>
        <button id="add" onClick={() => setCount(increment())}>{button('${entry}-panel', count)}</button>
        <button id="lazy" onClick={load}>{icon(message)}</button>
      </section>
    }`])),
}

// Keep the mixed case too: its text-only clients must load without the
// panel's external JSX runtime, even when the runtime URL is unavailable.
const sharedJsx = {
  ...shared,
  'title.js': `'use client'
    import { jsx } from 'react/jsx-runtime'
    import { icon } from './icons.js'
    import { label } from './labels.js'
    export default function Title() { return jsx('h2', { children: icon(label('list-only')) }) }`,
  'pager.js': `'use client'
    import { jsx } from 'react/jsx-runtime'
    import { button } from './buttons.js'
    export default function Pager() { return jsx('footer', { children: button('next') }) }`,
}

const sharedNamespaces = {
  ...shared,
  'pager.js': `'use client'
    import * as React from 'react'
    import * as DOM from 'react-dom'
    import { jsx } from 'react/jsx-runtime'
    import { button } from './buttons.js'
    export default function Pager() {
      const [label, setLabel] = React.useState(() => button('next'))
      async function check() {
        const [react, dom] = await Promise.all([import('react'), import('react-dom')])
        DOM.flushSync(() => setLabel(React === react && DOM === dom ? 'same modules' : 'different modules'))
      }
      return jsx('button', { id: 'pager', onClick: check, children: label })
    }`,
}

const forwarding = {
  'main.jsx': `import First from './first.js'
    import Alias from './alias.js'
    import Second from './second.js'
    export default function Page() { return <section><First/><Alias/><Second/></section> }`,
  'alias.js': "'use client'; export { default } from './first.js'",
  'first.js': "'use client'; import './color.css'; export default function Item() { return 'first|' }",
  'second.js': "'use client'; import './color.css'; export default function Item() { return 'second|' }",
  'color.css': "section { color: rgb(10, 20, 30); background-image: url('./tile.svg?v=1#tile') }",
  'tile.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect id="tile" width="1" height="1"/></svg>',
}

const lazyPages = {
  'main.jsx': `import { pages } from './load.js'
    export default async function Main() { const { A } = await pages(); return <A/> }`,
  'other.jsx': `import { pages } from './load.js'
    export default async function Other() { const { B } = await pages(); return <B/> }`,
  'load.js': "export const pages = () => import('./pages.jsx')",
  'pages.jsx': `import Card from './card.js'
    import Badge from './badge.js'
    export const A = () => <Card/>
    export const B = () => <Badge/>`,
  'card.js': "'use client'; export default function Card() { return 'card-only' }",
  'badge.js': "'use client'; export default function Badge() { return 'badge-only' }",
}

/** @param {string} base @param {string} moduleId @param {Record<string, string>} sources */
async function publish(base, moduleId, sources) {
  const root = join(base, moduleId)
  const directory = join(root, 'dist')
  await mkdir(root)
  await Promise.all(Object.entries(sources).map(([file, source]) => writeFile(join(root, file), source)))
  const entries = Object.fromEntries(['main', 'other'].filter(id => Object.hasOwn(sources, id + '.jsx'))
    .map(id => [id, { source: './' + id + '.jsx' }]))
  const manifest = await buildRscModule({ root, outputDir: directory, entries, moduleId, buildId: 'v1' })
  return { manifest, directory }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {Awaited<ReturnType<typeof publish>>[]} artifacts
 */
async function startHost(t, artifacts) {
  const worker = await startRscWorker(new URL('./fixtures/browser-renderer.mjs', import.meta.url), {
    workerData: { directories: artifacts.map(a => a.directory) }, signal: AbortSignal.timeout(10_000),
  })
  t.after(() => worker.close())
  const runtime = await build({
    absWorkingDir: packageRoot, entryPoints: ['./test/fixtures/production-client.mjs'],
    platform: 'browser', format: 'esm', bundle: true, write: false, minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const host = '127.0.0.1'
  const app = defineApp({
    plugins: [use(http), use({
      inject: ['http'],
      /** @param {import('@deepseek-ai/cordis').Context} ctx */
      apply(ctx) {
        ctx.http.route('GET', '/favicon.ico', request => { request.status = 204 })
        ctx.http.route('GET', '/runtime.js', request => {
          request.type = 'text/javascript'
          request.body = runtime.outputFiles[0].text
        })
        ctx.http.route('GET', '/dom.js', request => {
          request.type = 'text/javascript'
          request.body = 'export { flushSync } from "./runtime.js"'
        })
        for (const { directory, manifest } of artifacts) {
          const { moduleId, buildId, targets } = manifest
          const prefix = `/assets/${moduleId}/${buildId}`
          const styles = (manifest.styles ?? []).map(path => `<link rel="stylesheet" href="${prefix}/${path}">`)
          ctx.http.route('GET', prefix + '/*', createRscAssetHandler(directory, manifest))
          for (const entryId of manifest.entries) {
            ctx.http.route('GET', `/flight/${moduleId}/${entryId}`, createRscFlightHandler(worker, () => ({
              target: { moduleId, buildId, entryId }, input: null, context: null,
            })))
          }
          ctx.http.route('GET', '/' + moduleId, request => {
            request.type = 'html'
            request.body = `<!doctype html>${styles.join('')}
              <nav><button id="main">A</button><button id="other">B</button></nav>
              <main data-module-id="${moduleId}" data-build-id="${buildId}"
                    data-index="${prefix}/${targets.browser}"></main>
              <script type="importmap">{"imports":{
                "react":"/runtime.js","react/jsx-runtime":"/runtime.js","react-dom":"/dom.js"
              }}</script>
              <script type="module" src="/runtime.js"></script>`
          })
        }
      },
    })],
    entries: [use(httpListener, { host, port: 0 })],
  })
  const running = await app.start({ signal: AbortSignal.timeout(5000) })
  t.after(() => running.stop())
  const address = running.ctx.http.address()
  assert.ok(address)
  return `http://${host}:${address.port}`
}

/**
 * Record actual browser requests, including preloads. Count only artifact JS,
 * with the build index as the first level of the observed initiator chain.
 * @param {import('playwright-core').Page} page
 * @param {string} url
 * @param {boolean} [slow]
 */
async function open(page, url, slow = false) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  if (slow) await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency, downloadThroughput: -1, uploadThroughput: -1,
  })
  const prefix = new URL(url).origin + '/assets/'
  /** @param {string} path @param {string | undefined} type */
  const script = (path, type) => type?.toLowerCase() === 'script' || /\.m?js$/.test(new URL(path).pathname)
  /** @type {string[]} */
  const errors = []
  /** @type {Map<string, number>} */
  const depths = new Map()
  let requests = 0
  cdp.on('Network.requestWillBeSent', ({ request, initiator, type }) => {
    if (!script(request.url, type)) return
    if (!new URL(request.url).pathname.endsWith('.js')) errors.push(request.url)
    if (!request.url.startsWith(prefix)) return
    requests++
    const parent = initiator.stack?.callFrames[0]?.url ?? initiator.url
    depths.set(request.url, (depths.get(parent ?? '') ?? 0) + 1)
  })
  /** @type {import('playwright-core').Response[]} */
  const responses = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('response', response => {
    if (response.url().startsWith(prefix) && script(response.url(), response.request().resourceType())) {
      responses.push(response)
    }
  })
  await page.goto(url)
  const indexPath = await page.locator('main').getAttribute('data-index')
  return async () => {
    assert.deepEqual(errors, [])
    assert.equal(responses.length, requests)
    const bodies = await Promise.all(responses.map(async response => {
      assert.ok(response.ok(), response.url())
      const bytes = await response.body()
      assert.ok(bytes.length, response.url())
      return bytes
    }))
    const index = responses.findIndex(response => new URL(response.url()).pathname === indexPath)
    assert.ok(index >= 0)
    return {
      requests, indexBytes: bodies[index].length, bytes: bodies.reduce((n, body) => n + body.length, 0),
      depth: Math.max(...depths.values()), source: Buffer.concat(bodies).toString(),
    }
  }
}

/** @param {import('playwright-core').Page} page @param {string} entry @param {number} count */
async function rendered(page, entry, count) {
  const expected = Array.from({ length: count }, (_, i) => `item-${entry}${i}|`).join('')
  await page.waitForFunction(text => document.querySelector('main')?.textContent === text, expected)
}

test('production client modules load by page through Worker Flight', { timeout: 90_000 }, async t => {
  const executablePath = process.env.AINESS_TEST_CHROMIUM_EXECUTABLE ?? [
    chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find(existsSync)
  if (!executablePath) return t.skip('Install Chromium to verify production RSC modules')
  const previous = process.env.NODE_ENV
  Reflect.set(process.env, 'NODE_ENV', 'production')
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV')
    else Reflect.set(process.env, 'NODE_ENV', previous)
  })
  const directory = await mkdtemp(join(tmpdir(), 'ainess-production-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await symlink(join(packageRoot, 'node_modules'), join(directory, 'node_modules'), 'junction')
  const artifacts = await Promise.all([
    publish(directory, 'small', components('main', 5)),
    publish(directory, 'large', components('main', 50)),
    publish(directory, 'split', { ...components('main', 5), ...components('other', 45) }),
    publish(directory, 'shared', shared),
    publish(directory, 'shared-jsx', sharedJsx),
    publish(directory, 'shared-namespaces', sharedNamespaces),
    publish(directory, 'forwarding', forwarding),
    publish(directory, 'pages', lazyPages),
    ...(benchmark ? [publish(directory, 'counter', components('main', 50, true))] : []),
  ])
  const origin = await startHost(t, artifacts)
  const browser = await chromium.launch({ executablePath, headless: true })
  t.after(() => browser.close())
  t.diagnostic(`Chromium ${browser.version()}`)
  let small = 0
  for (const name of ['small', 'large', 'split']) {
    await t.test(name, async subtest => {
      const page = await browser.newPage()
      subtest.after(() => page.close())
      const measure = await open(page, origin + '/' + name)
      await rendered(page, 'main', name === 'large' ? 50 : 5)
      const { source, ...stats } = await measure()
      subtest.diagnostic(JSON.stringify(stats))
      if (name === 'small') small = stats.requests
      if (name === 'large') {
        assert.ok(stats.requests <= 5, `50 clients requested ${stats.requests} files`)
        assert.ok(stats.bytes < 12_240)
      }
      if (name === 'split') {
        assert.equal(stats.requests, small)
        assert.doesNotMatch(source, /item-other/)
        await page.locator('#other').click()
        await rendered(page, 'other', 45)
        const other = await measure()
        assert.match(other.source, /item-other/)
        subtest.diagnostic(`B loaded ${other.requests - stats.requests} additional files`)
        await page.locator('#main').click()
        await rendered(page, 'main', 5)
        assert.equal((await measure()).requests, other.requests, 'returning to A must reuse its modules')
      }
    })
  }

  await t.test('a shared server import keeps page-specific clients separate', async subtest => {
    const page = await browser.newPage()
    subtest.after(() => page.close())
    const measure = await open(page, origin + '/pages')
    await page.getByText('card-only').waitFor()
    assert.doesNotMatch((await measure()).source, /badge-only/)
    await page.locator('#other').click()
    await page.getByText('badge-only').waitFor()
    assert.match((await measure()).source, /badge-only/)
  })

  await t.test('a pure re-export and a shared stylesheet need no forwarding or empty JS', async subtest => {
    const page = await browser.newPage()
    subtest.after(() => page.close())
    const [asset, measure] = await Promise.all([
      page.waitForResponse(response => response.request().resourceType() === 'image'),
      open(page, origin + '/forwarding'),
    ])
    const manifest = artifacts.find(artifact => artifact.manifest.moduleId === 'forwarding')?.manifest
    const tile = manifest?.files.find(file => file.public && file.path.endsWith('.svg'))
    assert.ok(tile)
    assert.equal(asset.status(), 200)
    assert.equal(asset.url(), `${origin}/assets/forwarding/v1/${tile.path}?v=1`)
    assert.equal(await asset.text(), forwarding['tile.svg'])
    const section = page.locator('section')
    assert.equal(await section.textContent(), 'first|first|second|')
    assert.equal(await section.evaluate(node => getComputedStyle(node).color), 'rgb(10, 20, 30)')
    assert.equal(await section.evaluate(node => getComputedStyle(node).backgroundImage), `url("${asset.url()}#tile")`)
    const stats = await measure()
    assert.ok(stats.requests <= 3, 'at most the index and two implementations')
  })

  for (const name of ['shared-jsx', 'shared', 'shared-namespaces']) {
    await t.test(`${name} dependencies load together and retain state across A → B → A`, async subtest => {
      const page = await browser.newPage()
      subtest.after(() => page.close())
      const measure = await open(page, origin + '/' + name)
      const before = await page.evaluate(() => performance.timeOrigin)
      const add = page.locator('#add')
      await add.click()
      await page.getByText('main-panel:1').waitFor()
      const { source, ...stats } = await measure()
      subtest.diagnostic(JSON.stringify(stats))
      assert.match(source, /list-only/)
      assert.doesNotMatch(source, /other-panel|lazy-only-marker/)
      assert.match(await page.locator('main').innerText(), /\[next:0\]/)
      if (name === 'shared-namespaces') {
        await page.locator('#pager').click()
        await page.locator('#pager', { hasText: 'same modules' }).waitFor()
        assert.equal((await measure()).requests, stats.requests)
      }
      await page.locator('#other').click()
      await page.getByText('other-panel:1').waitFor()
      await add.click()
      await page.getByText('other-panel:2').waitFor()
      const both = await measure()
      assert.match(both.source, /other-panel/)
      assert.doesNotMatch(both.source, /lazy-only-marker/)
      await page.locator('#main').click()
      await page.getByText('main-panel:2').waitFor()
      assert.equal((await measure()).requests, both.requests)
      assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'started')), ['state', 'labels', 'buttons'])
      assert.equal(await page.evaluate(() => performance.timeOrigin), before)
      await page.locator('#lazy').click()
      await page.getByText('lazy-only-marker').waitFor()
      const after = await measure()
      assert.match(after.source, /lazy-only-marker/)
      assert.ok(after.requests > both.requests)
      assert.ok(stats.requests <= 3, `overlapping client dependencies requested ${stats.requests} files`)
    })
  }

  if (benchmark) await t.test('time to the first successful counter click', async subtest => {
    const samples = []
    for (let i = 0; i < 5; i++) {
      const page = await browser.newPage()
      try {
        const measure = await open(page, origin + '/counter', true)
        await page.waitForFunction(() => document.getElementById('counter')?.textContent === '0')
        await page.locator('#counter').click()
        await page.locator('#counter', { hasText: '1' }).waitFor()
        const elapsed = await page.evaluate(() => Math.round(performance.getEntriesByName('counted')[0].startTime))
        const { source, ...stats } = await measure()
        samples.push(elapsed)
        subtest.diagnostic(JSON.stringify({ ...stats, elapsed }))
      } finally {
        await page.close()
      }
    }
    subtest.diagnostic(`${latency} ms latency, unthrottled bandwidth, median ${samples.sort((a, b) => a - b)[2]} ms`)
  })
})
