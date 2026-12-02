import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'

const buildNames = ['Alpha', 'Beta']

/** @param {string} origin @param {() => void} releaseSlowBuild */
export async function verifyNextStreaming(origin, releaseSlowBuild) {
  const deadline = new AbortController()
  const timeout = setTimeout(() => deadline.abort(new Error('Fast SSR content waited for the slow build')), 5_000)
  try {
    const response = await fetch(origin, { signal: deadline.signal })
    assert.ok(response.body)
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let html = ''
    while (!html.includes('<h2>Alpha</h2>')) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false, 'The fast build must reach the response before the slow build is released')
      html += chunk.value
    }
    assert.ok(html.includes('<h1>Next app with independent RSC modules</h1>'))
    assert.ok(!html.includes('<h2>Beta</h2>'))
    assert.doesNotMatch(html, /<script[\s>]/i)
    clearTimeout(timeout)
    releaseSlowBuild()
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) html += chunk.value
    const lateContent = html.indexOf('<h2>Beta</h2>')
    assert.ok(lateContent > 0)
    assert.ok(html.search(/<script[\s>]/i) > lateContent, 'Even delayed SSR content precedes the first script')
  } finally {
    clearTimeout(timeout)
    releaseSlowBuild()
    deadline.abort()
  }
}

/** @param {string} origin */
export async function verifyRscNextBrowser(origin) {
  const response = await fetch(origin)
  assert.equal(response.status, 200)
  const html = await response.text()
  // Next can send completed Suspense sections after the main element's closing tag.
  const contentEnd = Math.max(html.indexOf('</main>'), html.lastIndexOf('</section>'))
  const sectionIds = [...html.matchAll(/<section id="([^"]+)"/g)].map(match => match[1])
  assert.equal(sectionIds.length, buildNames.length)
  assert.equal(new Set(sectionIds).size, buildNames.length, 'Each island needs its own server component IDs')
  assert.ok(contentEnd >= 0, 'Next response should contain the document body content')
  for (const heading of buildNames) assert.ok(html.indexOf(`<h2>${heading}</h2>`) < contentEnd &&
    html.includes(`<h2>${heading}</h2>`), `${heading} should be present in the SSR document`)
  const scripts = [...html.matchAll(/<script(?=[\s>])/gi)]
  assert.ok(scripts.length > 2, 'Next runtime and Flight scripts should remain in the response')
  assert.ok(scripts.every(script => script.index > contentEnd), 'All script elements should follow the rendered body')
  assert.ok(html.includes('id="next-article-schema"'), 'The first response must include the native page JSON-LD')
  assert.ok(html.includes('self.__next_f'), 'The document should still contain native Next Flight')

  const executablePath = process.env.AINESS_TEST_CHROMIUM_EXECUTABLE ?? [
    chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find(path => existsSync(path))
  if (!executablePath) return false
  const browser = await chromium.launch({ executablePath, headless: true })
  try {
    const page = await browser.newPage()
    // Next chunks and the application-provided island runtime can have separate CDN origins.
    const runtime = 'https://island-runtime.test'
    await page.route(origin + '/runtime/island.mjs', route => route.fulfill({
      contentType: 'text/javascript', body: `export { hydrateRscNextIsland } from '${runtime}/runtime/island.mjs'`,
    }))
    for (const [cdn, prefix] of [['https://next-assets.test', '/_next/'], [runtime, '/runtime/']]) {
      await page.route(cdn + '/**', async route => {
        const { pathname, search } = new URL(route.request().url())
        if (!pathname.startsWith(prefix)) return route.fulfill({ status: 404, body: 'Unpublished CDN path' })
        const response = await route.fetch({ url: origin + pathname + search })
        return route.fulfill({ response, headers: { ...response.headers(), 'Access-Control-Allow-Origin': '*' } })
      })
    }
    await page.addInitScript(() => {
      document.addEventListener('build-script', event => {
        const title = /** @type {CustomEvent<string>} */ (event).detail
        document.body.dataset.scriptRuns = (document.body.dataset.scriptRuns ?? '') + title + ' '
      })
    })
    await page.route('**/favicon.ico', route => route.fulfill({ status: 204, body: '' }))
    /** @type {string[]} */
    const errors = []
    page.on('pageerror', error => errors.push(String(error)))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    await page.goto(origin)
    const timeOrigin = await page.evaluate(() => performance.timeOrigin)

    async function waitForIslands() {
      for (const heading of buildNames) {
        const island = page.locator('[data-ainess-rsc]').filter({ has: page.getByRole('heading', { name: heading }) })
        await island.locator('form[data-hydrated="true"]').waitFor({ timeout: 10_000 }).catch(error => {
          assert.deepEqual(errors, [])
          throw error
        })
        const state = island.locator('section > script[data-build-state]')
        const script = island.locator('section > script[data-build-script]')
        assert.equal(await state.textContent(), JSON.stringify({ title: heading }))
        assert.equal(await script.getAttribute('data-build-script'), heading)
      }
      assert.equal(await page.locator('script[data-build-script]').count(), buildNames.length)
      assert.equal(await page.locator('body').getAttribute('data-script-runs'), 'Alpha Beta ')
    }

    await waitForIslands()
    const schema = page.locator('script#next-article-schema')
    assert.equal(await schema.count(), 1, 'the native page JSON-LD must hydrate once')
    assert.equal(await schema.evaluate(element => element.parentElement?.tagName), 'MAIN')
    for (const heading of buildNames) {
      const island = page.locator('[data-ainess-rsc]').filter({ has: page.getByRole('heading', { name: heading }) })
      await island.getByLabel(`${heading} title`).fill(`${heading} edited`)
      await island.getByRole('button', { name: 'Save', exact: true }).click()
      await island.getByText(`${heading} saved ${heading} edited for reader`, { exact: true }).waitFor({ timeout: 10_000 })
    }
    await page.getByLabel('Native title').fill('same document')
    await page.getByRole('button', { name: 'Native submit' }).click()
    await page.getByText('Native saved same document', { exact: true }).waitFor({ timeout: 10_000 })

    const render = await page.locator('main').getAttribute('data-next-render')
    assert.ok(render)
    /** @param {string} pathname */
    const flight = pathname => page.waitForResponse(response => response.request().method() === 'GET' &&
      response.request().headers().rsc === '1' && new URL(response.url()).pathname === pathname &&
      response.headers()['content-type']?.startsWith('text/x-component') === true, { timeout: 10_000 })
    const refreshed = flight('/')
    await page.getByRole('button', { name: 'Refresh Next page' }).click()
    await refreshed
    await page.waitForFunction(value => document.querySelector('main')?.dataset.nextRender !== value, render)
    await waitForIslands()
    for (const heading of buildNames) {
      const result = page.getByText(`${heading} saved ${heading} edited for reader`, { exact: true })
      assert.equal(await result.count(), 1, `${heading} island should keep its state across an equivalent refresh`)
    }

    const navigated = flight('/away')
    await page.getByRole('link', { name: 'Go to another page' }).click()
    await navigated
    await page.getByRole('heading', { name: 'Another Next page' }).waitFor({ timeout: 10_000 })
    assert.equal(await schema.count(), 0, 'the previous page owns and removes its JSON-LD')
    assert.equal(await page.locator('[data-ainess-rsc]').count(), 0)
    assert.equal(await page.locator('script[data-build-script]').count(), 0)
    const returned = flight('/')
    await page.getByRole('link', { name: 'Back to modules' }).click()
    await returned
    await waitForIslands()
    assert.equal(await schema.count(), 1)
    assert.equal(await schema.evaluate(element => element.parentElement?.tagName), 'MAIN')
    assert.equal(await page.locator('[data-ainess-rsc]').count(), 2)
    assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
  return true
}
