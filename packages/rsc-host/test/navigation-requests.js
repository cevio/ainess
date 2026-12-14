import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { http, httpListener } from '@ainess/http'
import { mountRscHost } from '@ainess/rsc-host'
import { openRscArtifact } from '@ainess/rsc/artifact'
import { startRscArtifactWorker } from '@ainess/rsc/worker'
import { Context } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { publishNavigation, shell } from './fixtures/navigation.js'
import { navigationMetrics } from './navigation-metrics.js'

/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('playwright-core').Browser} Browser */
/** @typedef {import('node:test').TestContext} TestContext */
const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const benchmark = process.env.AINESS_RSC_BUILD_BENCHMARK === '1'
const runtime = `
  import { hydrateRscHostPage } from '@ainess/rsc-host/browser'
  export { createElement, useLayoutEffect, useState } from 'react'
  export { jsx, jsxs } from 'react/jsx-runtime'
  hydrateRscHostPage({ onRecoverableError: error => console.error(error) }).then(root => {
    window.rscHost = root
    document.addEventListener('click', event => {
      const link = event.target.closest('a')
      if (!link) return
      event.preventDefault()
      performance.mark('navigate')
      root.navigate(link.href)
    })
  })`

/** @param {TestContext} t @param {boolean} shared */
async function startHost(t, shared) {
  const workspace = await mkdtemp(join(tmpdir(), 'ainess-navigation-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await symlink(join(packageRoot, 'node_modules'), join(workspace, 'node_modules'), 'junction')
  /** @param {string} moduleId @param {string} buildId */
  async function publish(moduleId, buildId) {
    const directory = await publishNavigation(workspace, moduleId, buildId, shared)
    const artifact = await openRscArtifact(directory)
    const renderer = await startRscArtifactWorker(artifact, { signal: AbortSignal.timeout(5_000) })
    t.after(() => renderer.close())
    return { directory: artifact.root, renderer, artifact }
  }

  const browser = await build({
    stdin: { contents: runtime, resolveDir: packageRoot }, bundle: true, platform: 'browser', format: 'esm',
    target: 'es2023', write: false, minify: true, define: { 'process.env.NODE_ENV': '"production"' },
  })
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(http).await()
  const scripts = new Map([['/runtime.js', browser.outputFiles[0].text]])
  if (shared) scripts.set('/shared', shell)
  for (const [path, body] of scripts) {
    ctx.http.route('GET', path, request => {
      request.type = 'text/javascript'
      request.body = body
    })
  }
  ctx.http.route('GET', '/favicon.ico', request => { request.status = 204 })
  /** @type {Map<string, import('@ainess/rsc-host').RscHostBuild>} */
  const providers = new Map()
  /** @type {string[]} */
  const resolved = []
  const host = await mountRscHost(ctx.http, {
    assetsPath: '/assets',
    builds: [await publish('overview', 'v1')],
    async resolveBuild({ moduleId, buildId }) {
      const id = moduleId + '/' + buildId
      resolved.push(id)
      return providers.get(id)
    },
    pages: [{
      path: '/:moduleId/:buildId/:entryId',
      clientEntry: '/runtime.js',
      importMap: { imports: {
        react: '/runtime.js', 'react/jsx-runtime': '/runtime.js', ...shared && { 'dashboard-shell': '/shared' },
      } },
      resolve(request) {
        const { moduleId, buildId, entryId } = request.params
        assert.ok(moduleId && buildId && entryId)
        const input = { rows: Number(request.query.rows ?? 1) }
        return { slots: [{ target: { moduleId, buildId, entryId }, input, context: null }] }
      },
    }],
  })
  t.after(() => host.close())
  await ctx.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = ctx.http.address()
  assert.ok(address)
  const origin = 'http://127.0.0.1:' + address.port
  // Deploy the provider only after the Gateway and its browser entry are running.
  /** @param {string} buildId */
  async function deploy(buildId) {
    providers.set('directory/' + buildId, await publish('directory', buildId))
  }
  await deploy('v1')
  return { origin, deploy, resolved, shared }
}

/** @param {Page} page @param {string} release */
async function ready(page, release) {
  // Sample each frame to keep locator retry backoff out of the interaction time.
  await page.waitForFunction(key =>
    document.querySelector('main[data-ready=true]')?.getAttribute('data-release') === key, release)
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement)
    .getPropertyValue('--release').trim()), release)
}

/** @param {Page} page @param {string} release */
async function order(page, release) {
  return page.evaluate(key => Reflect.get(window, 'starts')[key], release)
}

/** @param {Page} page @param {number} rows @param {string} [release] */
async function toggle(page, rows, release = 'directory-v1') {
  await ready(page, release)
  assert.equal(await page.locator('tbody tr').count(), rows)
  await page.locator('tbody button').first().click()
  await page.getByText(release + ' Enabled', { exact: true }).waitFor()
  assert.deepEqual(await order(page, release), ['state', 'field', 'row'])
}

/** @param {Page} page */
async function overview(page) {
  await ready(page, 'overview-v1')
  await page.locator('#sidebar').click()
  await page.getByText('Opened', { exact: true }).waitFor()
}

/** @param {Browser} browser @param {number} latency */
async function openPage(browser, latency) {
  const page = await browser.newPage()
  page.setDefaultTimeout(8_000)
  /** @type {string[]} */
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  const measure = await navigationMetrics(page, latency)
  /** @param {boolean} navigating */
  async function sample(navigating) {
    const elapsed = await page.evaluate(navigation => Math.round(performance.measure('interaction', {
      start: navigation ? 'navigate' : 0, end: 'operated',
    }).duration), navigating)
    const stats = await measure()
    assert.deepEqual(errors, [])
    assert.equal(stats.flight, navigating ? 1 : 0)
    return { ...stats, elapsed }
  }
  return { page, measure, sample, errors }
}

/**
 * @param {TestContext} t
 * @param {Browser} browser
 * @param {Awaited<ReturnType<typeof startHost>>} app
 * @param {{rows?: number, latency?: number, upgrade?: boolean}} options
 */
async function navigate(t, browser, app, { rows = 1, latency = 0, upgrade = false }) {
  const { shared } = app
  const { page, sample, measure, errors } = await openPage(browser, latency)
  try {
    await page.goto(app.origin + '/overview/v1/home?rows=' + rows)
    await overview(page)
    const identity = await page.evaluate(() => performance.timeOrigin)
    await page.locator('#menu').click()
    await page.getByText('Settings', { exact: true }).waitFor()
    await page.locator('#avatar').click()
    await page.getByText('User', { exact: true }).waitFor()
    const initial = await sample(false)
    assert.doesNotMatch(initial.source, /list-only|account-only|detail-only/)
    assert.ok(initial.files.every(file => !file.url.startsWith('/assets/directory/')))
    assert.equal(initial.files.filter(file => file.url === '/shared').length, Number(shared))
    await page.getByRole('link', { name: 'List' }).click()
    await toggle(page, rows)
    const first = await sample(true)
    assert.match(first.source, /list-only/)
    assert.doesNotMatch(first.source, /account-only|detail-only/)
    assert.ok(first.files.every(file => file.url.startsWith('/assets/directory/v1/')))
    await page.getByRole('link', { name: 'Overview' }).click()
    await overview(page)
    const back = await sample(true)
    await page.getByRole('link', { name: 'List' }).click()
    await toggle(page, rows)
    const again = await sample(true)
    assert.equal(await page.evaluate(() => performance.timeOrigin), identity)
    assert.equal(await page.evaluate(() => Reflect.get(window, 'shellLoads')), shared ? 1 : 2)
    await page.getByText('N', { exact: true }).click()
    await page.getByText('Edits 2', { exact: true }).waitFor()
    if (upgrade) {
      await page.locator('#details').click()
      await page.getByText('detail-only', { exact: true }).waitFor()
      assert.match((await measure()).source, /detail-only/)
      await page.getByRole('link', { name: 'Account' }).click()
      await page.locator('form[data-page="account-only"]').waitFor()
      const account = await measure()
      assert.match(account.source, /account-only/)
      assert.doesNotMatch(account.source, /list-only/)
      assert.deepEqual(await order(page, 'directory-v1'), ['state', 'field', 'row', 'account'])
      await app.deploy('v2')
      await page.evaluate(() => window.rscHost.navigate('/directory/v2/list'))
      await toggle(page, 1, 'directory-v2')
      const upgraded = await measure()
      assert.ok(upgraded.files.length)
      assert.ok(upgraded.files.every(file => file.url.startsWith('/assets/directory/v2/')))
      assert.equal(await page.evaluate(() => Reflect.get(window, 'shellLoads')), shared ? 1 : 3)
      await page.evaluate(() => window.rscHost.navigate('/directory/v1/list'))
      await ready(page, 'directory-v1')
      await page.getByText('directory-v1 Disabled').waitFor()
      assert.equal((await measure()).requests, 0)
      assert.deepEqual(app.resolved, ['directory/v1', 'directory/v2'])
      assert.equal(await page.evaluate(() => performance.timeOrigin), identity)
    }
    assert.deepEqual(errors, [])
    const measurements = { initial, first, back, again }
    for (const [step, { source, ...stats }] of Object.entries(measurements)) {
      t.diagnostic(JSON.stringify({ step, rows, shared, ...stats }))
    }
    return measurements
  } finally {
    await page.close()
  }
}

/** @param {TestContext} t @param {Browser} browser @param {string} origin @param {number} rows
 * @param {number} latency */
async function coldList(t, browser, origin, rows, latency) {
  const { page, sample, measure, errors } = await openPage(browser, latency)
  try {
    const response = await page.goto(origin + '/directory/v1/list?rows=' + rows)
    assert.ok(response)
    const html = await response.text()
    assert.match(html, /<table>/)
    assert.equal(html.match(/<tr>/g)?.length ?? 0, rows)
    if (!rows) {
      await ready(page, 'directory-v1')
      assert.deepEqual(await order(page, 'directory-v1'), ['state'])
      const empty = await measure()
      assert.doesNotMatch(empty.source, /account-only|detail-only/)
      assert.deepEqual(errors, [])
      return
    }
    await toggle(page, rows)
    const { source, ...stats } = await sample(false)
    assert.doesNotMatch(source, /account-only|detail-only/)
    t.diagnostic(JSON.stringify({ step: 'coldList', rows, ...stats }))
    return stats
  } finally {
    await page.close()
  }
}

/** @param {TestContext} t @param {Browser} browser */
export async function checkNavigation(t, browser) {
  const old = process.env.NODE_ENV
  Reflect.set(process.env, 'NODE_ENV', 'production')
  t.after(() => {
    if (old === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV')
    else Reflect.set(process.env, 'NODE_ENV', old)
  })
  t.diagnostic('Chromium ' + browser.version())
  const app = await startHost(t, false)
  const latency = benchmark ? 150 : 0
  const timings = []
  for (let i = 0; i < (benchmark ? 5 : 1); i++) {
    const trip = await navigate(t, browser, app, { latency, upgrade: i === 0 })
    const cold = await coldList(t, browser, app.origin, 1, latency)
    assert.ok(cold)
    timings.push({ ...trip, cold })
  }
  const twenty = await navigate(t, browser, app, { rows: 20 })
  await coldList(t, browser, app.origin, 0, 0)
  const shared = await navigate(t, browser, await startHost(t, true), { upgrade: true })
  if (benchmark) {
    for (const step of /** @type {const} */ (['initial', 'cold', 'first', 'back', 'again'])) {
      const samples = timings.map(result => result[step].elapsed).sort((a, b) => a - b)
      t.diagnostic(`${step} median ${samples[2]} ms, ${latency} ms latency`)
    }
  }
  t.diagnostic(`JS bytes on A → B with/without shared shell: ${shared.first.bytes}/${timings[0].first.bytes}`)
  for (const { back, again } of [twenty, shared, ...timings]) {
    assert.equal(back.requests, 0)
    assert.equal(again.requests, 0)
  }
  for (const { first, cold } of timings) {
    assert.equal(first.requests, twenty.first.requests)
    assert.ok(first.requests <= 3, `A → B requested ${first.requests} scripts`)
    assert.ok([...first.files, ...cold.files].every(file => file.url.endsWith('.js')))
  }
}
