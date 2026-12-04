import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { renderToString } from 'react-dom/server'
import { composePage } from '../dist/page-shape.js'

/** @typedef {typeof import('./fixtures/navigation-client.mjs')} NavigationFixture */

test('the browser host reconciles concurrent page and slot navigation', { timeout: 45_000 }, async t => {
  const executablePath = process.env.AINESS_TEST_CHROMIUM_EXECUTABLE ?? [
    chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find(existsSync)
  if (!executablePath) return t.skip('Install Chromium to verify hydration and navigation')
  const bundle = await build({
    absWorkingDir: fileURLToPath(new URL('../', import.meta.url)),
    entryPoints: ['./test/fixtures/navigation-client.mjs'], bundle: true, format: 'esm', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"development"' }, write: false,
  })
  const initial = ['previous-0', 'previous-1']
  const data = {
    mode: 'development', pagePath: '/initial', builds: [], streams: initial.map(value =>
      Buffer.from(`0:${JSON.stringify(value)}\n`).toString('base64')),
  }
  const html = '<!doctype html><html><head><title>Previous</title><link rel="stylesheet" href="/app.css"></head>' +
    `<body><div id="ainess-rsc-root">${renderToString(composePage(initial))}</div>` +
    `<script id="ainess-rsc-page" type="application/json">${JSON.stringify(data)}</script></body></html>`
  const browser = await chromium.launch({ executablePath, headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const origin = 'https://navigation.test'
  const module = origin + '/browser.js'
  await page.route(origin + '/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/browser.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text })
    if (path.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: '' })
    return route.fulfill({ contentType: 'text/html', body: html })
  })

  await t.test('unmount keeps an application stylesheet sharing the URL of a host stylesheet', async () => {
    await page.goto(origin + '/initial')
    const remaining = await page.evaluate(async url => {
      const owned = document.createElement('link')
      owned.rel = 'stylesheet'
      owned.href = '/shared.css'
      owned.setAttribute('data-ainess-rsc-style', '')
      const print = /** @type {HTMLLinkElement} */ (owned.cloneNode())
      print.removeAttribute('data-ainess-rsc-style')
      print.media = 'print'
      document.head.append(owned, print)
      const script = document.getElementById('ainess-rsc-page')
      if (!script?.textContent) throw new Error('Missing test payload')
      script.textContent = JSON.stringify({ ...JSON.parse(script.textContent), slotStyles: [['/shared.css'], []] })
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await visible('previous-0previous-1')
      root.unmount()
      return { owned: owned.isConnected, print: print.isConnected }
    }, module)
    assert.deepEqual(remaining, { owned: false, print: true })
  })

  await t.test('stops hydration when layout preparation cancels the request', async () => {
    await page.goto(origin + '/initial?cancel-layout')
    const result = await page.evaluate(async url => {
      try {
        const { root } = /** @type {NavigationFixture} */ (await import(url))
        root.unmount()
        return 'hydrated'
      } catch (error) {
        return String(error)
      }
    }, module)
    assert.equal(result, 'Error: Layout changed before hydration')
  })

  for (const stage of ['empty page layout selection', 'page layout composition', 'slot layout composition']) {
    await t.test(`keeps the displayed page when ${stage} cancels the update`, async () => {
      await page.goto(origin + '/initial')
      const shown = await page.evaluate(async ({ url, stage }) => {
        const { root, visible, styles, layoutHooks } = /** @type {NavigationFixture} */ (await import(url))
        await visible('previous-0previous-1')
        const caller = new AbortController()
        const reason = new Error('Layout cancelled the update')
        layoutHooks.select = page => {
          if (stage === 'empty page layout selection' && page.path === '/empty') caller.abort(reason)
        }
        layoutHooks.compose = (page, value) => {
          if ((stage === 'page layout composition' && page.path === '/target') ||
            (stage === 'slot layout composition' && value === 'target-updated-0')) caller.abort(reason)
        }
        const pending = stage === 'slot layout composition'
          ? root.refreshSlot(0, '/initial?id=target', { signal: caller.signal })
          : root.navigate(stage === 'empty page layout selection' ? '/empty?id=target' : '/target?id=target',
            { signal: caller.signal })
        const originalReason = await pending.then(() => false, error => error === reason)
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        return { originalReason, text: document.getElementById('ainess-rsc-root')?.textContent,
          title: document.title, styles: styles() }
      }, { url: module, stage })
      assert.deepEqual(shown, { originalReason: true, text: 'previous-0previous-1', title: 'Previous', styles: ['/app.css'] })
    })
  }

  await t.test('immediate cached navigation preserves hydration', async () => {
    await page.goto(origin + '/initial?immediate')
    const errors = await page.evaluate(async url => {
      const fixture = /** @type {NavigationFixture} */ (await import(url))
      await fixture.visible('fast-0fast-1')
      return fixture.errors
    }, module)
    assert.deepEqual(errors, [])
  })

  await t.test('an invalid slot leaves pending navigation running', async () => {
    await page.goto(origin + '/initial')
    const actual = await page.evaluate(async url => {
      const { root, pause, result } = /** @type {NavigationFixture} */ (await import(url))
      const release = pause('target', 'page', 0)
      const pending = result(root.navigate('/target?id=target'))
      const bad = await result(root.refreshSlot(99))
      release()
      return [bad, await pending]
    }, module)
    assert.match(actual[0], /Unknown RSC page slot/)
    assert.equal(actual[1], 'ok')
  })

  await t.test('transport errors and explicit cancellation roll back a progressive page', async () => {
    await page.goto(origin + '/initial')
    const actual = await page.evaluate(async url => {
      const { root, pause, result, visible, styles } = /** @type {NavigationFixture} */ (await import(url))
      const outcomes = []
      for (const label of ['failed', 'canceled']) {
        const finish = pause(label, 'page', 0)
        const caller = new AbortController()
        const running = result(root.navigate('/other?id=' + label, { signal: caller.signal }))
        await visible(label + '-0' + label + '-1')
        if (label === 'failed') finish(new Error('transport failed'))
        else caller.abort(new Error('caller canceled'))
        outcomes.push(await running)
        await visible('previous-0previous-1')
      }
      return { outcomes, title: document.title, styles: styles() }
    }, module)
    assert.match(actual.outcomes[0], /transport failed/)
    assert.match(actual.outcomes[1], /caller canceled/)
    assert.equal(actual.title, 'Previous')
    assert.deepEqual(actual.styles, ['/app.css'])
  })

  await t.test('aborting the host lifetime restores the still-mounted page', async () => {
    await page.goto(origin + '/initial')
    const actual = await page.evaluate(async url => {
      const { root, lifetime, pause, result, visible, styles } = /** @type {NavigationFixture} */ (await import(url))
      pause('partial', 'page', 0)
      const running = result(root.navigate('/other?id=partial'))
      await visible('partial-0partial-1')
      lifetime.abort(new Error('application stopped'))
      const stopped = await running
      const retry = await result(root.navigate('/target'))
      await visible('previous-0previous-1')
      return { stopped, retry, styles: styles(), title: document.title }
    }, module)
    assert.match(actual.stopped, /application stopped/)
    assert.match(actual.retry, /application stopped/)
    assert.equal(actual.title, 'Previous')
    assert.deepEqual(actual.styles, ['/app.css'])
  })

  await t.test('refreshing the original page cancels a destination with no visible slots', async () => {
    await page.goto(origin + '/initial')
    const actual = await page.evaluate(async url => {
      const { root, pause, result, visible, requests } = /** @type {NavigationFixture} */ (await import(url))
      const first = pause('target', 'page', 0, 'first')
      const second = pause('target', 'page', 1, 'first')
      const navigating = result(root.navigate('/target?id=target'))
      await Promise.all([first.entered, second.entered])
      await visible('previous-0previous-1')
      const refresh = await result(root.refreshSlot(1, undefined, { signal: AbortSignal.timeout(3000) }))
      const destination = await navigating
      await visible('previous-0default-updated-1')
      return { destination, refresh, title: document.title, requests }
    }, module)
    assert.match(actual.destination, /AbortError/)
    assert.equal(actual.refresh, 'ok')
    assert.equal(actual.title, 'Previous')
    assert.deepEqual(actual.requests, ['/target?id=target:page', '/initial:1'])
  })

  await t.test('refreshes the visible slot immediately while its sibling is still opening', async () => {
    await page.goto(origin + '/initial')
    const actual = await page.evaluate(async url => {
      const { root, pause, result, visible, requests, styles } = /** @type {NavigationFixture} */ (await import(url))
      const releaseSibling = pause('target', 'page', 1, 'first')
      const navigating = result(root.navigate('/target?id=target'))
      await visible('target-0')
      const refreshing = result(root.refreshSlot(0, undefined, { signal: AbortSignal.timeout(3000) }))
      let beforeRelease
      try {
        await visible('target-updated-0')
        beforeRelease = { refresh: await refreshing, requests: requests.slice() }
      } finally {
        releaseSibling()
      }
      const destination = await navigating
      await visible('target-updated-0target-1')
      return { beforeRelease, destination, title: document.title, styles: styles() }
    }, module)
    assert.deepEqual(actual.beforeRelease, { refresh: 'ok', requests: ['/target?id=target:page', '/target?id=target:0'] })
    assert.equal(actual.destination, 'ok')
    assert.equal(actual.title, 'target')
    assert.deepEqual(actual.styles, ['/app.css', '/target-1.css', '/target-updated-0.css'])
  })

  for (const stop of ['failure', 'cancel', 'replace']) {
    await t.test('revokes a partial page and its live refresh on page ' + stop, async () => {
      await page.goto(origin + '/initial')
      const actual = await page.evaluate(async ({ url, stop }) => {
        const { root, pause, result, visible, styles } = /** @type {NavigationFixture} */ (await import(url))
        const releaseSibling = pause('target', 'page', 1, 'first')
        const caller = new AbortController()
        const navigating = result(root.navigate('/target?id=target', { signal: caller.signal }))
        await visible('target-0')
        pause('edit', 'refresh', 0)
        const refreshing = result(root.refreshSlot(0, '?id=edit'))
        await visible('edit-updated-0')
        if (stop === 'failure') releaseSibling(new Error('page transport failed'))
        if (stop === 'cancel') caller.abort(new Error('caller canceled page'))
        if (stop === 'replace') await root.navigate('/next?id=next')
        const outcomes = await Promise.all([navigating, refreshing])
        await visible(stop === 'replace' ? 'next-0next-1' : 'previous-0previous-1')
        return { outcomes, styles: styles(), title: document.title }
      }, { url: module, stop })
      const reason = stop === 'failure' ? /page transport failed/
        : stop === 'cancel' ? /caller canceled page/ : /AbortError/
      for (const outcome of actual.outcomes) assert.match(outcome, reason)
      assert.equal(actual.title, stop === 'replace' ? 'next' : 'Previous')
      assert.deepEqual(actual.styles, stop === 'replace' ? ['/app.css', '/next-0.css', '/next-1.css'] : ['/app.css'])
    })
  }

  for (const order of ['refresh first', 'page first']) {
    await t.test('refreshes a still-opening slot with ' + order, async () => {
      await page.goto(origin + '/initial')
      const actual = await page.evaluate(async ({ url, order }) => {
        const { root, pause, result, visible, styles } = /** @type {NavigationFixture} */ (await import(url))
        const releaseOriginal = pause('target', 'page', 1, 'first')
        const navigating = result(root.navigate('/target?id=target'))
        await visible('target-0')
        const releaseRefresh = pause('edit', 'refresh', 1, 'first')
        const refreshing = result(root.refreshSlot(1, '?id=edit'))
        if (order === 'refresh first') {
          releaseRefresh()
          await visible('target-0edit-updated-1')
          releaseOriginal()
        } else {
          releaseOriginal()
          await navigating
          releaseRefresh()
        }
        const outcomes = await Promise.all([navigating, refreshing])
        await visible('target-0edit-updated-1')
        return { outcomes, styles: styles() }
      }, { url: module, order })
      assert.deepEqual(actual.outcomes, ['ok', 'ok'])
      assert.deepEqual(actual.styles, ['/app.css', '/edit-updated-1.css', '/target-0.css'])
    })
  }

  for (const previous of ['original', 'earlier refresh']) {
    await t.test('a failed refresh restores the latest successful slot model from ' + previous, async () => {
      await page.goto(origin + '/initial')
      const actual = await page.evaluate(async ({ url, previous }) => {
        const { root, pause, result, visible, styles } = /** @type {NavigationFixture} */ (await import(url))
        const releaseOriginal = pause('target', 'page', 1, 'first')
        const navigating = result(root.navigate('/target?id=target'))
        await visible('target-0')
        if (previous === 'earlier refresh') {
          await root.refreshSlot(1, '?id=saved', { signal: AbortSignal.timeout(3000) })
          await visible('target-0saved-updated-1')
        }
        const failRefresh = pause('edit', 'refresh', 1)
        const refreshing = result(root.refreshSlot(1, '?id=edit'))
        await visible('target-0edit-updated-1')
        releaseOriginal()
        const destination = await navigating
        failRefresh(new Error('slot transport failed'))
        const failed = await refreshing
        await visible(previous === 'original' ? 'target-0target-1' : 'target-0saved-updated-1')
        return { destination, failed, title: document.title, styles: styles() }
      }, { url: module, previous })
      assert.equal(actual.destination, 'ok')
      assert.match(actual.failed, /slot transport failed/)
      assert.equal(actual.title, 'target')
      const restored = previous === 'original' ? '/target-1.css' : '/saved-updated-1.css'
      assert.deepEqual(actual.styles, ['/app.css', '/target-0.css', restored].sort())
    })
  }

  await t.test('slot updates preserve their peers and unmount releases owned styles and pending work', async () => {
    await page.goto(origin + '/initial')
    const actual = await page.evaluate(async url => {
      const { root, pause, result, visible, styles } = /** @type {NavigationFixture} */ (await import(url))
      pause('old', 'refresh', 0)
      const old = result(root.refreshSlot(0, '?id=old'))
      const releasePeer = pause('peer', 'refresh', 1)
      const peer = result(root.refreshSlot(1, '?id=peer'))
      await visible('old-updated-0peer-updated-1')
      await root.refreshSlot(0, '?id=latest')
      releasePeer()
      await visible('latest-updated-0peer-updated-1')
      const before = styles()
      pause('pending', 'refresh', 0)
      const pending = result(root.refreshSlot(0, '?id=pending'))
      root.unmount()
      return { old: await old, peer: await peer, before, after: styles(), canceled: await pending,
        again: await result(root.navigate('/target')) }
    }, module)
    assert.match(actual.old, /AbortError/)
    assert.equal(actual.peer, 'ok')
    assert.deepEqual(actual.before, ['/app.css', '/latest-updated-0.css', '/peer-updated-1.css'])
    assert.deepEqual(actual.after, ['/app.css'])
    assert.match(actual.canceled, /AbortError/)
    assert.match(actual.again, /AbortError/)
  })
})
