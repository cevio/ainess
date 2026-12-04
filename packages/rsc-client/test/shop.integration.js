import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'

const flightMediaType = 'application/vnd.ainess.rsc-navigation.v1'

test('compiled shop Controllers serve two SSR pages with a shared hydrated layout', { timeout: 90_000 }, async t => {
  if (process.env.NODE_ENV !== 'production') {
    const { NODE_TEST_CONTEXT: _testContext, ...env } = process.env
    const { stdout } = await promisify(execFile)(process.execPath, ['--test', fileURLToPath(import.meta.url)], {
      env: { ...env, NODE_ENV: 'production' }, timeout: 85_000,
    })
    t.diagnostic(stdout.trim())
    return
  }

  const { buildWeb } = await import('../../rsc-site-build/dist/index.js')
  const { createShop } = await import('./fixtures/shop/ainess.config.mjs')
  const fixture = fileURLToPath(new URL('./fixtures/shop/', import.meta.url))
  const webPackage = fileURLToPath(new URL('../', import.meta.url))
  const sandbox = await mkdtemp(join(tmpdir(), 'ainess-web-shop-'))
  /** @type {() => Promise<void>} */
  let stop = async () => {}
  /** @type {() => Promise<void>} */
  let closeBrowser = async () => {}
  t.after(async () => {
    try {
      await closeBrowser()
    } finally {
      try { await stop() } finally { await rm(sandbox, { recursive: true, force: true }) }
    }
  })
  const modules = join(sandbox, 'node_modules')
  await mkdir(join(modules, '@ainess'), { recursive: true })
  await symlink(webPackage, join(modules, '@ainess/rsc-client'), 'junction')
  await Promise.all(['@ainess/http', '@ainess/rsc', 'react', 'react-dom', 'react-server-dom-webpack'].map(name =>
    symlink(join(webPackage, 'node_modules', name), join(modules, name), 'junction')))
  const root = join(sandbox, 'source')
  await cp(fixture, root, { recursive: true })
  const directory = join(sandbox, 'release')
  await buildWeb({ root, outputDir: directory, layout: 'src/web/layout.tsx', moduleId: 'shop', buildId: 'v1' })
  await rm(root, { recursive: true })

  const manifest = JSON.parse(await readFile(join(directory, 'web-manifest.json'), 'utf8'))
  assert.equal(manifest.version, 1)
  assert.deepEqual(manifest.build, { moduleId: 'shop', buildId: 'v1' })
  /** @type {{ path: string; entryId: string }[]} */
  const pages = manifest.pages
  assert.deepEqual(pages.map(page => page.path).sort(), ['/', '/products/:id'])
  assert.equal(new Set(pages.map(page => page.entryId)).size, 2)
  for (const path of ['index.controller.js', 'products/[id].controller.js', 'api/health.controller.js']) {
    assert.ok((await stat(join(directory, manifest.controllerDirectory, path))).isFile())
  }

  const app = await createShop(directory).start()
  stop = app.stop
  const address = app.ctx.http.address()
  assert.ok(address)
  const origin = 'http://127.0.0.1:' + address.port
  const expectations = /** @type {const} */ ([
    ['/', '茶叶目录', 0],
    ['/products/42', '桂花乌龙', 1],
    ['/products/7', '茉莉白茶', 2],
  ])
  const [homeHtml] = await Promise.all(expectations.map(async ([path, heading, quantity]) => {
    const response = await fetch(origin + path)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^text\/html\b/)
    const html = await response.text()
    assert.match(html, /<html lang="zh-CN">/)
    assert.match(html, /<title>山间茶铺<\/title>/)
    assert.ok(html.includes('<h1>' + heading + '</h1>'), heading)
    assert.match(html, /<nav aria-label="茶铺导航">/)
    assert.match(html, new RegExp('<output [^>]*>' + quantity + '</output>'))
    assert.match(html, /<button[^>]*disabled=""[^>]*>增加数量<\/button>/)
    assert.ok(html.indexOf('<script') > html.indexOf('</footer>') && html.indexOf('</footer>') > -1)
    assert.ok(html.includes(manifest.clientEntry))
    return html
  }))
  assert.match(homeHtml, /href="\/products\/42"/)

  const cssUrl = /<link rel="stylesheet"[^>]*href="([^"]+)"/.exec(homeHtml)?.[1]
  assert.ok(cssUrl)
  const css = await fetch(new URL(cssUrl, origin))
  assert.equal(css.status, 200)
  assert.match(css.headers.get('content-type') ?? '', /^text\/css\b/)
  assert.match(await css.text(), /41,\s*95,\s*86|#295f56/i)
  const client = await fetch(new URL(manifest.clientEntry, origin))
  assert.equal(client.status, 200)
  assert.match(client.headers.get('content-type') ?? '', /javascript/)
  assert.ok((await client.text()).length)
  const publicFile = await fetch(origin + '/shipping.txt')
  assert.equal(publicFile.status, 200)
  assert.equal((await publicFile.text()).trim(), '工作日发货')
  const literal = await fetch(origin + '/' + encodeURIComponent('实测 配送%.txt'))
  assert.equal(literal.status, 200)
  assert.equal((await literal.text()).trim(), '支持预订')
  const headers = { Accept: flightMediaType }
  const flight = await fetch(origin + '/products/42', { headers })
  assert.equal(flight.status, 200)
  assert.equal(flight.headers.get('content-type')?.split(';')[0], flightMediaType)
  assert.match(await flight.text(), /桂花乌龙/)
  const api = await fetch(origin + '/api/health', { headers })
  assert.equal(api.status, 200)
  assert.match(api.headers.get('content-type') ?? '', /^application\/json\b/)
  assert.deepEqual(await api.json(), { status: 'ready' })
  assert.equal((await fetch(origin + '/products/missing')).status, 404)

  const executablePath = process.env.AINESS_TEST_CHROMIUM_EXECUTABLE ?? [
    chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].find(existsSync)
  assert.ok(executablePath, 'Install Chromium or set AINESS_TEST_CHROMIUM_EXECUTABLE')
  const browser = await chromium.launch({ executablePath, headless: true })
  closeBrowser = () => browser.close()
  const page = await browser.newPage({ locale: 'zh-CN' })
  page.setDefaultTimeout(8000)
  /** @type {string[]} */
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error' && !message.location().url.endsWith('/favicon.ico')) errors.push(message.text())
  })

  for (const [path, heading, quantity] of expectations.slice(0, 2)) {
    assert.equal((await page.goto(origin + path))?.status(), 200)
    await page.getByRole('heading', { name: heading, exact: true }).waitFor()
    await page.getByRole('button', { name: '配送信息' }).click()
    await page.getByText('工作日发货', { exact: true }).waitFor()
    const add = page.getByRole('button', { name: '增加数量' })
    await add.click()
    const output = page.locator('output').filter({ hasText: new RegExp('^' + (quantity + 1) + '$') })
    await output.waitFor()
    const border = await output.evaluate(element => getComputedStyle(element.parentElement ?? element).borderTopColor)
    assert.equal(border, 'rgb(41, 95, 86)')
    if (path === '/') {
      await page.getByRole('button', { name: '预览数量', exact: true }).click()
      const preview = page.getByTestId('quantity-preview')
      await preview.waitFor()
      assert.equal(await preview.textContent(), '<p>1 件 · conditional</p>')
      await page.getByRole('button', { name: '浏览器预览', exact: true }).click()
      await page.getByText('<p>1 件 · browser</p>', { exact: true }).waitFor()
    }
    if (path === '/products/42') {
      const model = await page.locator('article script[data-product-json="42"]').textContent()
      assert.equal(JSON.parse(model ?? 'null')?.name, '桂花乌龙')
    }
  }
  assert.deepEqual(errors, [])
})
