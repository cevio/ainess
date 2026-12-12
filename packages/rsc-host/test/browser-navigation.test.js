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
    if (path.endsWith('.css')) {
      const name = path.slice(1, -4)
      const slot = name.match(/-(\d+)$/)?.[1]
      const body = `:root { --${slot ? 'slot-' + slot : name}: ${name}; --has-${name}: 1 }`
      return route.fulfill({ contentType: 'text/css', headers: { 'cache-control': 'no-store' }, body })
    }
    return route.fulfill({ contentType: 'text/html', body: html })
  })

  /** @param {string} path */
  async function holdStylesheet(path) {
    let receive = (/** @type {import('playwright-core').Route} */ _route) => {}
    /** @type {Promise<import('playwright-core').Route>} */
    const requested = new Promise(resolve => { receive = resolve })
    await page.route(origin + path, route => receive(route), { times: 1 })
    return { requested }
  }

  async function openStyledPage() {
    await page.goto(origin + '/initial')
    await page.evaluate(async url => {
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await root.navigate('/target?id=base')
      await visible('base-0base-1')
    }, module)
  }

  async function displayedPage() {
    return page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const css = getComputedStyle(document.documentElement)
      const links = [...document.head.querySelectorAll('link')].map(link => link.getAttribute('href')).sort()
      return { text: document.getElementById('ainess-rsc-root')?.textContent, links,
        first: css.getPropertyValue('--slot-0'), second: css.getPropertyValue('--slot-1') }
    })
  }

  const base = {
    text: 'base-0base-1', links: ['/app.css', '/base-0.css', '/base-1.css'], first: 'base-0', second: 'base-1',
  }

  await t.test('activating a loaded sheet never fetches it again, including on browsers with moveBefore', async t => {
    /** @type {string[]} */
    const requests = []
    const record = (/** @type {import('playwright-core').Request} */ request) => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/base-')) requests.push(path)
    }
    page.on('request', record)
    t.after(() => { page.off('request', record) })
    await openStyledPage()
    assert.deepEqual(await displayedPage(), base)
    assert.deepEqual(requests.sort(), ['/base-0.css', '/base-1.css'])
  })

  await t.test('reordering keeps loaded stylesheets intact and never moves application links', async () => {
    await openStyledPage()
    const result = await page.evaluate(async url => {
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      const [app, first, second] = document.head.querySelectorAll('link')
      const sheets = [first.sheet, second.sheet]
      const previous = app.previousSibling
      await root.navigate('/target?id=base&reverse=1')
      await visible('reverse-0reverse-1')
      return {
        order: [...document.head.querySelectorAll('link')].map(link => link.getAttribute('href')),
        loaded: first.sheet === sheets[0] && (second.isConnected
          ? second.sheet === sheets[1]
          : [...document.head.querySelectorAll('link')].every(link => link.sheet)),
        app: app.isConnected && app.previousSibling === previous,
      }
    }, module)
    assert.deepEqual(result, {
      order: ['/app.css', '/base-1.css', '/base-0.css'], loaded: true, app: true,
    })
  })

  async function openWithoutMoveBefore() {
    await page.goto(origin + '/initial')
    await page.evaluate(() => { Object.defineProperty(document.head, 'moveBefore', { value: undefined }) })
  }

  await t.test('Chromium 153 exposes moveBefore but cannot preserve stylesheet links', async () => {
    await page.goto(origin + '/initial')
    await page.evaluate(async url => {
      Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 Chrome/153.0.0.0 Safari/537.36' })
      document.head.moveBefore = () => { throw new Error('Unsafe stylesheet move') }
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await root.navigate('/cascade?id=original')
      await visible('original-0')
      await root.navigate('/cascade?id=swapped&reverse')
      await visible('swapped-0')
    }, module)
    assert.equal((await displayedPage()).first, 'a-0')
  })

  for (const stop of ['failure', 'cancel', 'rollback']) {
    await t.test('reordering without moveBefore preserves the active cascade on ' + stop, async t => {
      await openWithoutMoveBefore()
      await page.evaluate(async url => {
        const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
        await root.navigate('/cascade?id=original')
        await visible('original-0')
      }, module)
      const original = { text: 'original-0', links: ['/a-0.css', '/app.css', '/b-0.css'], first: 'b-0', second: '' }
      assert.deepEqual(await displayedPage(), original)
      /** @type {string[]} */
      const requests = []
      const record = (/** @type {import('playwright-core').Request} */ request) => {
        if (request.resourceType() === 'stylesheet') requests.push(new URL(request.url()).pathname)
      }
      page.on('request', record)
      t.after(() => { page.off('request', record) })
      const sheet = await holdStylesheet('/b-0.css')
      const update = await page.evaluateHandle(async ({ url, stop }) => {
        const { root, pause, result } = /** @type {NavigationFixture} */ (await import(url))
        const caller = new AbortController()
        const finish = stop === 'rollback' ? pause('next', 'refresh', 0) : undefined
        const pending = result(root.refreshSlot(0, '?id=next&reverse', { signal: caller.signal }))
        return { caller, finish, pending }
      }, { url: module, stop })
      const route = await sheet.requested
      try {
        const before = await displayedPage()
        assert.equal(before.text, original.text)
        assert.equal(before.first, original.first)
        if (stop === 'cancel') {
          await update.evaluate(({ caller, pending }) => {
            caller.abort(new Error('cancel reorder'))
            return pending
          })
          assert.deepEqual(await displayedPage(), original)
        }
      } finally {
        if (stop === 'failure') await route.abort()
        else await route.fallback()
      }
      if (stop === 'rollback') {
        await page.evaluate(async url => {
          const { visible } = /** @type {NavigationFixture} */ (await import(url))
          await visible('next-updated-0')
        }, module)
        assert.equal((await displayedPage()).first, 'a-0')
        await update.evaluate(({ finish }) => finish?.(new Error('failed tail')))
      }
      const failure = await update.evaluate(({ pending }) => pending)
      assert.match(failure, stop === 'failure' ? /b-0\.css/ : stop === 'cancel' ? /cancel reorder/ : /failed tail/)
      await update.dispose()
      assert.deepEqual(await displayedPage(), original)
      assert.deepEqual(requests, ['/b-0.css'])
      const retained = await page.evaluate(async url => {
        const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
        await root.refreshSlot(0, '?id=retry&reverse')
        await visible('retry-updated-0')
        const links = [...document.head.querySelectorAll('link')]
        await root.refreshSlot(0, '?id=same&reverse')
        await visible('same-updated-0')
        return links.every(link => link.isConnected)
      }, module)
      assert.ok(retained)
      assert.deepEqual(await displayedPage(), { ...original, text: 'same-updated-0', first: 'a-0' })
      assert.deepEqual(requests, ['/b-0.css', '/b-0.css'])
    })
  }

  const pair = { text: 'pair-0pair-1', links: ['/a-0.css', '/app.css', '/b-0.css'], first: 'b-0', second: '' }

  for (const timing of ['before', 'after']) {
    await t.test(`without moveBefore rollback releases styles ${timing} the other refresh finishes`, async () => {
      await openWithoutMoveBefore()
      const rollback = await page.evaluate(async ({ url, timing }) => {
        const { root, visible, pause, result, styles } = /** @type {NavigationFixture} */ (await import(url))
        await root.navigate('/target?id=base')
        await visible('base-0base-1')
        const caller = new AbortController()
        const fail = pause('peer', 'refresh', 1)
        const peer = result(root.refreshSlot(1, '?id=peer', { signal: caller.signal }))
        await visible('base-0peer-updated-1')
        const finish = timing === 'before' ? pause('saved', 'refresh', 0) : undefined
        const saved = root.refreshSlot(0, '?id=saved')
        if (!finish) await saved
        await visible('saved-updated-0peer-updated-1')
        if (finish) caller.abort(new Error('cancel peer'))
        else fail(new Error('failed peer'))
        const reason = await peer
        await visible('saved-updated-0base-1')
        const links = styles()
        finish?.()
        await saved
        return { reason, links }
      }, { url: module, timing })
      assert.match(rollback.reason, timing === 'before' ? /cancel peer/ : /failed peer/)
      assert.ok(!rollback.links.includes('/peer-updated-1.css'))
      assert.deepEqual(await displayedPage(), {
        text: 'saved-updated-0base-1', links: ['/app.css', '/base-1.css', '/saved-updated-0.css'],
        first: 'saved-updated-0', second: 'base-1',
      })
    })
  }

  await t.test('without moveBefore a streaming slot applies both sheets before its peer reorders them', async () => {
    await openWithoutMoveBefore()
    const partial = await page.evaluate(async url => {
      const { root, pause, visible } = /** @type {NavigationFixture} */ (await import(url))
      const first = pause('pair', 'page', 0, 'first')
      const pending = root.navigate('/shared-order?id=pair')
      await visible('pair-1')
      const css = getComputedStyle(document.documentElement)
      const state = [css.getPropertyValue('--slot-0'), css.getPropertyValue('--has-b-0')]
      first()
      await pending
      await visible('pair-0pair-1')
      return state
    }, module)
    assert.deepEqual(partial, ['a-0', '1'])
    assert.deepEqual(await displayedPage(), pair)
  })

  await t.test('without moveBefore a styleless refresh waits for the reordered peer stylesheet', async () => {
    await openWithoutMoveBefore()
    await page.evaluate(async url => {
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await root.navigate('/shared-order?id=pair')
      await visible('pair-0pair-1')
    }, module)
    assert.deepEqual(await displayedPage(), pair)
    const sheet = await holdStylesheet('/b-0.css')
    const pending = page.evaluate(async url => {
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await root.refreshSlot(0, '?id=plain')
      await visible('plain-updated-0pair-1')
    }, module)
    const route = await sheet.requested
    const before = await displayedPage()
    await route.fallback()
    await pending
    assert.equal(before.text, pair.text)
    assert.equal(before.first, pair.first)
    assert.deepEqual(await displayedPage(), { ...pair, text: 'plain-updated-0pair-1', first: 'a-0' })
  })

  await t.test('an arriving slot can make a pending stylesheet copy unnecessary', async () => {
    await openWithoutMoveBefore()
    await page.evaluate(async url => {
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await root.navigate('/cascade?id=original')
      await visible('original-0')
    }, module)
    const sheet = await holdStylesheet('/b-0.css')
    const resume = await page.evaluateHandle(async url => {
      const { root, pause, result } = /** @type {NavigationFixture} */ (await import(url))
      const first = pause('pair', 'page', 0, 'first')
      const pending = result(root.navigate('/shared-order?id=pair', { signal: AbortSignal.timeout(3000) }))
      return () => { first(); return pending }
    }, module)
    const route = await sheet.requested
    try {
      assert.equal(await resume.evaluate(finish => finish()), 'ok')
    } finally {
      await route.abort()
      await resume.dispose()
    }
    assert.deepEqual(await displayedPage(), pair)
  })

  await t.test('a refresh can supersede the order initially requested by page metadata', async () => {
    await openWithoutMoveBefore()
    await page.evaluate(async url => {
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await root.navigate('/target?id=base')
      await visible('base-0base-1')
    }, module)
    const sheet = await holdStylesheet('/base-1.css')
    const resume = await page.evaluateHandle(async url => {
      const { root, pause, result, visible } = /** @type {NavigationFixture} */ (await import(url))
      const first = pause('base', 'page', 0, 'first')
      const pending = result(root.navigate('/target?id=base&reverse', { signal: AbortSignal.timeout(3000) }))
      return async () => {
        await visible('reverse-1')
        await root.refreshSlot(1, '?id=fresh')
        first()
        return pending
      }
    }, module)
    const route = await sheet.requested
    try {
      assert.equal(await resume.evaluate(finish => finish()), 'ok')
    } finally {
      await route.abort()
      await resume.dispose()
    }
    assert.deepEqual(await displayedPage(), {
      text: 'reverse-0fresh-updated-1', links: ['/app.css', '/base-1.css', '/fresh-updated-1.css'],
      first: '', second: 'fresh-updated-1',
    })
  })

  await t.test('a slow refresh preserves shared styles and the edited input in the other slot', async () => {
    await page.goto(origin + '/initial')
    await page.evaluate(async url => {
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await root.navigate('/form?id=base')
      await visible('base-0')
    }, module)
    await page.locator('input').fill('edited')
    const form = await page.locator('input').evaluateHandle(input => {
      const shared = document.querySelector('link[href="/shared.css"]')
      const peer = document.querySelector('link[href="/base-1.css"]')
      return () => ({
        input: input.isConnected && /** @type {HTMLInputElement} */ (input).value,
        shared: shared?.isConnected && document.querySelectorAll('link[href="/shared.css"]').length,
        version: getComputedStyle(document.documentElement).getPropertyValue('--shared'),
        peer: peer?.isConnected && getComputedStyle(document.documentElement).getPropertyValue('--slot-1'),
      })
    })
    const expected = { input: 'edited', shared: 1, version: 'shared', peer: 'base-1' }
    const sheet = await holdStylesheet('/slow-updated-0.css')
    const pending = page.evaluate(async url => {
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await root.refreshSlot(0, '?id=slow')
      await visible('slow-updated-0')
    }, module)
    const route = await sheet.requested
    try {
      const previous = await displayedPage()
      assert.equal(previous.text, 'base-0')
      assert.equal(previous.first, 'base-0')
      assert.deepEqual(await form.evaluate(inspect => inspect()), expected)
    } finally {
      await route.fulfill({ contentType: 'text/css', body: ':root { --slot-0: slow-updated-0 }' })
    }
    await pending
    assert.deepEqual(await displayedPage(), {
      text: 'slow-updated-0', links: ['/app.css', '/base-1.css', '/shared.css', '/slow-updated-0.css'],
      first: 'slow-updated-0', second: 'base-1',
    })
    assert.deepEqual(await form.evaluate(inspect => inspect()), expected)
    await form.dispose()
  })

  await t.test('a page without styles releases old styles only when its view arrives', async () => {
    await openStyledPage()
    const plain = await page.evaluateHandle(async url => {
      const { root, pause, visible } = /** @type {NavigationFixture} */ (await import(url))
      const first = pause('plain', 'page', 0, 'first')
      const second = pause('plain', 'page', 1, 'first')
      const pending = root.navigate('/plain?id=plain')
      await Promise.all([first.entered, second.entered])
      return async () => {
        first()
        second()
        await pending
        await visible('plain-0plain-1')
      }
    }, module)
    assert.deepEqual(await displayedPage(), base)
    await plain.evaluate(resume => resume())
    assert.deepEqual(await displayedPage(), { text: 'plain-0plain-1', links: ['/app.css'], first: '', second: '' })
    await plain.dispose()
  })

  await t.test('a failed stylesheet rejects the refresh and keeps the last working slot and its peer', async () => {
    await openStyledPage()
    await page.route(origin + '/broken-updated-0.css', route => route.abort(), { times: 1 })
    const failure = await page.evaluate(async url => {
      const { root, visible, result } = /** @type {NavigationFixture} */ (await import(url))
      await root.refreshSlot(0, '?id=saved')
      await visible('saved-updated-0base-1')
      return result(root.refreshSlot(0, '?id=broken'))
    }, module)
    assert.match(failure, /broken-updated-0\.css/)
    assert.deepEqual(await displayedPage(), {
      text: 'saved-updated-0base-1', links: ['/app.css', '/base-1.css', '/saved-updated-0.css'],
      first: 'saved-updated-0', second: 'base-1',
    })
    await page.evaluate(async url => {
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await root.refreshSlot(0, '?id=broken')
      await visible('broken-updated-0base-1')
    }, module)
    assert.equal((await displayedPage()).first, 'broken-updated-0')
  })

  await t.test('a ready slot can commit before its sibling CSS and rolls back with its styles on error', async () => {
    await openStyledPage()
    const sheet = await holdStylesheet('/partial-1.css')
    const navigation = page.evaluate(async url => {
      const { root, result } = /** @type {NavigationFixture} */ (await import(url))
      return result(root.navigate('/other?id=partial'))
    }, module)
    const route = await sheet.requested
    try {
      await page.waitForFunction(() => getComputedStyle(document.documentElement)
        .getPropertyValue('--slot-0') === 'partial-0', undefined, { timeout: 3000 })
      const partial = await displayedPage()
      assert.equal(partial.text, 'partial-0')
      assert.equal(partial.second, '')
    } finally {
      await route.abort()
    }
    assert.match(await navigation, /partial-1\.css/)
    await page.evaluate(async url => {
      const { visible } = /** @type {NavigationFixture} */ (await import(url))
      await visible('base-0base-1')
    }, module)
    assert.deepEqual(await displayedPage(), base)
  })

  await t.test('a successful refresh releases the page from waiting for the replaced slot CSS', async () => {
    await openStyledPage()
    const sheet = await holdStylesheet('/partial-1.css')
    const navigation = await page.evaluateHandle(async url => {
      const { root, pause, visible, result } = /** @type {NavigationFixture} */ (await import(url))
      const tail = pause('partial', 'page', 1)
      const pending = result(root.navigate('/other?id=partial', { signal: AbortSignal.timeout(3000) }))
      await tail.entered
      tail()
      return async () => {
        await visible('partial-0')
        await root.refreshSlot(1, '?id=edited')
        await visible('partial-0edited-updated-1')
        return pending
      }
    }, module)
    const route = await sheet.requested
    try {
      assert.equal(await navigation.evaluate(refresh => refresh()), 'ok')
    } finally {
      await route.abort()
      await navigation.dispose()
    }
    assert.deepEqual(await displayedPage(), {
      text: 'partial-0edited-updated-1', links: ['/app.css', '/edited-updated-1.css', '/partial-0.css'],
      first: 'partial-0', second: 'edited-updated-1',
    })
  })

  for (const stop of ['cancel', 'replace', 'unmount']) {
    await t.test('releases pending styles on ' + stop + ' before the stylesheet responds', async () => {
      await openStyledPage()
      const replacing = stop === 'replace'
      const sheet = await holdStylesheet(replacing ? '/late-0.css' : '/late-updated-0.css')
      const caller = await page.evaluateHandle(() => new AbortController())
      const pending = page.evaluate(async ({ url, caller, replacing }) => {
        const { root, pause } = /** @type {NavigationFixture} */ (await import(url))
        if (replacing) pause('late', 'page', 1, 'first')
        const update = replacing ? root.navigate('/other?id=late') : root.refreshSlot(0, '?id=late', {
          signal: caller.signal,
        })
        return update.then(() => 'ok', error => error === caller.signal.reason ? 'caller reason' : error.name)
      }, { url: module, caller, replacing })
      const route = await sheet.requested
      try {
        if (replacing) {
          // The sibling CSS is ready before its Flight and must not affect the current page.
          await page.waitForFunction(() => Array.from(document.styleSheets)
            .some(sheet => sheet.href?.endsWith('/late-1.css')), undefined, { timeout: 3000 })
          const previous = await displayedPage()
          assert.equal(previous.text, base.text)
          assert.equal(previous.second, base.second)
        }
        await page.evaluate(async ({ url, caller, stop }) => {
          const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
          if (stop === 'cancel') caller.abort(new Error('stop this slot'))
          if (stop === 'unmount') root.unmount()
          if (stop === 'replace') {
            await root.navigate('/next?id=next')
            await visible('next-0next-1')
          }
        }, { url: module, caller, stop })
        assert.equal(await pending, stop === 'cancel' ? 'caller reason' : 'AbortError')
        const displayed = await displayedPage()
        assert.ok(displayed.links.every(path => !path?.startsWith('/late-')))
      } finally {
        await route.fulfill({ contentType: 'text/css', body: ':root { --slot-0: stale }' })
        await caller.dispose()
      }
      if (stop === 'cancel') assert.deepEqual(await displayedPage(), base)
      if (stop === 'unmount') {
        assert.deepEqual(await displayedPage(), { text: '', links: ['/app.css'], first: '', second: '' })
      }
      if (stop === 'replace') {
        assert.deepEqual(await displayedPage(), {
          text: 'next-0next-1', links: ['/app.css', '/next-0.css', '/next-1.css'], first: 'next-0', second: 'next-1',
        })
      }
    })
  }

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
    // Earlier Chromium adds a native throwIfAborted prefix to the same Error.
    assert.match(result, /^Error: .*Layout changed before hydration$/)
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

  // A letter names a stylesheet, commas separate slots. The first two refreshes keep their tails open.
  for (const [initial, updates, expected] of /** @type {const} */ ([
    ['b,d', [[1, 'b,ac'], [0, 'dc,ac']], ['d', 'c']],
    ['b,a,a', [[0, 'd,a,a'], [1, 'd,d,a'], [2, 'd,d,b']], ['d', 'a', 'b']],
  ])) {
    await t.test(`without moveBefore rolling back the second slot retains shared styles from ${initial}`, async () => {
      await openWithoutMoveBefore()
      const actual = await page.evaluate(async ({ url, initial, updates }) => {
        const { root, visible, pause, result } = /** @type {NavigationFixture} */ (await import(url))
        const views = initial.split(',').map((_, i) => `base-${i}`)
        await root.navigate('/target?id=base&styles=' + initial)
        await visible(views.join(''))
        const finish = pause('edit', 'refresh', 0)
        const fail = pause('edit', 'refresh', 1)
        const pending = []
        for (const [index, groups] of updates) {
          pending[index] = result(root.refreshSlot(index, '?id=edit&styles=' + groups))
          if (index === 2) await pending[index]
          views[index] = `edit-updated-${index}`
          await visible(views.join(''))
        }
        fail(new Error('roll back slot 1'))
        const failure = await pending[1]
        views[1] = 'base-1'
        await visible(views.join(''))
        const css = getComputedStyle(document.documentElement)
        const active = ['a', 'b', 'c', 'd'].filter(name => css.getPropertyValue('--has-' + name) === '1')
        finish()
        await pending[0]
        const links = [...document.querySelectorAll('link[data-ainess-rsc-style]')]
          .map(link => link.getAttribute('href'))
        return { failure, active, links }
      }, { url: module, initial, updates })
      assert.match(actual.failure, /roll back slot 1/)
      assert.deepEqual(actual.active, [...expected].sort())
      assert.deepEqual(actual.links, expected.map(name => `/${name}.css`))
    })
  }

  await t.test('a successful peer refresh releases a refresh waiting on an obsolete stylesheet copy', async () => {
    await openWithoutMoveBefore()
    await page.evaluate(async url => {
      const { root, visible } = /** @type {NavigationFixture} */ (await import(url))
      await root.navigate('/target?id=base&styles=a,ba')
      await visible('base-0base-1')
    }, module)
    const sheet = await holdStylesheet('/b.css')
    const clear = page.evaluate(async url => {
      const { root, result } = /** @type {NavigationFixture} */ (await import(url))
      return result(root.refreshSlot(0, '?id=clear&styles=,ba', { signal: AbortSignal.timeout(3000) }))
    }, module)
    const route = await sheet.requested
    try {
      await page.evaluate(async url => {
        const { root } = /** @type {NavigationFixture} */ (await import(url))
        await root.refreshSlot(1, '?id=peer&styles=a,c')
      }, module)
      assert.equal(await clear, 'ok')
    } finally {
      await route.abort()
    }
    assert.deepEqual(await displayedPage(), {
      text: 'clear-updated-0peer-updated-1', links: ['/app.css', '/c.css'], first: '', second: '',
    })
  })
})
