import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { hydrateRscNextIsland, mountRscNextIsland } from '../dist/browser.js'

/** @type {import('../dist/types.js').RscNextFragment} */
const fragment = { id: 'island', html: '', flight: '', mode: 'production' }
const element = /** @type {HTMLElement} */ ({})

test('rejects an already aborted island before reading Flight or touching the target element', async () => {
  const reason = new Error('route left')
  const seed = {
    ...fragment,
    /** @returns {string} */
    get flight() { throw new Error('Flight was read after cancellation') },
  }
  await assert.rejects(hydrateRscNextIsland(element, seed, AbortSignal.abort(reason)), error => error === reason)
})

test('aborts before hydration while Flight waits for a browser component', async () => {
  let open = () => {}
  /** @type {Promise<void>} */
  const started = new Promise(resolve => { open = resolve })
  const browserBuild = { moduleId: 'widgets', buildId: 'build', url: 'https://unused.invalid/index.mjs' }
  const flight = Buffer.from('1:I["widgets/build/widget",[],"default"]\n0:"$1"\n')
  const controller = new AbortController()
  const result = hydrateRscNextIsland(element, { ...fragment, flight: flight.toString('base64'), browserBuild },
    controller.signal, {
      loadBuild() {
        open()
        return new Promise(() => {})
      },
    })
  await started
  const reason = new Error('route replaced')
  controller.abort(reason)
  await assert.rejects(result, error => error === reason)
})

test('a replacement island can decode the same Flight bytes while the navigation stream is still open', {
  timeout: 1000,
}, async t => {
  const browserBuild = { moduleId: 'widgets', buildId: 'build', url: 'https://unused.invalid/index.mjs' }
  const flight = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('1:I["widgets/build/widget",[],"default"]\n0:"$1"\n'))
      t.after(() => controller.close())
    },
    cancel() { assert.fail('an island must not cancel Flight retained by the Next router') },
  })
  /** @type {import('../dist/types.js').RscNextNavigationFragment} */
  const navigation = { kind: 'navigation', id: fragment.id, flight, browserBuild, mode: fragment.mode }
  let start = () => {}
  /** @type {Promise<void>} */
  const decoding = new Promise(resolve => { start = resolve })
  const first = new AbortController()
  const pending = mountRscNextIsland(element, navigation, first.signal, {
    loadBuild() {
      start()
      return new Promise(() => {})
    },
  })
  await decoding
  const replaced = new Error('a newer navigation replaced the first island')
  first.abort(replaced)
  await assert.rejects(pending, error => error === replaced)

  const second = new AbortController()
  const replayed = mountRscNextIsland(element, navigation, second.signal, {
    loadBuild() {
      second.abort(replaced)
      return new Promise(() => {})
    },
  })
  await assert.rejects(replayed, error => error === replaced)
})

/** @param {import('node:test').TestContext} t @param {string} html @param {string} script @param {string} result */
async function assertBrowserOutput(t, html, script, result) {
  const executablePath = process.env.AINESS_TEST_CHROMIUM_EXECUTABLE ?? [
    chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].find(existsSync)
  if (!executablePath) return t.skip('No Chromium executable')
  const { outputFiles } = await build({
    bundle: true, write: false, define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: fileURLToPath(new URL('../', import.meta.url)), contents: script },
  })
  const browser = await chromium.launch({ executablePath, headless: true })
  try {
    const page = await browser.newPage()
    /** @type {string[]} */
    const errors = []
    page.on('pageerror', error => errors.push(String(error)))
    await page.setContent(html + '<output></output>')
    await page.evaluate(() => { Reflect.deleteProperty(AbortSignal, 'any') })
    await page.addScriptTag({ content: outputFiles[0].text })
    await page.waitForFunction(() => document.querySelector('output')?.textContent, undefined, { timeout: 4000 })
      .catch(error => {
        if (errors.length) assert.fail(errors.join('\n'))
        throw error
      })
    assert.equal(await page.locator('output').textContent(), result)
  } finally {
    await browser.close()
  }
}

test('disposing an island without native AbortSignal.any cancels its in-flight action only', { timeout: 15_000 }, async t => {
  await assertBrowserOutput(t, '<main><button>save</button></main>', `
    import { createElement, useEffect } from 'react'
    import { hydrateRscNextIsland } from './dist/browser.js'

    const flight = '1:I["widgets/build/widget",[],"default",1]\\n2:{"id":"widgets/build/save","bound":null}\\n' +
      '0:["$","$L1",null,{"action":"$h2"}]\\n'
    const fragment = {
      id: 'widget', mode: 'production', flight: btoa(flight), actionPath: '/action',
      browserBuild: { moduleId: 'widgets', buildId: 'build', url: '/index.mjs' },
    }
    let hydrated, actionStarted
    const ready = new Promise(resolve => { hydrated = resolve })
    const pending = new Promise(resolve => { actionStarted = resolve })
    globalThis.fetch = (url, { signal }) => {
      if (url !== '/action') throw new Error('Unexpected action URL: ' + url)
      actionStarted(signal)
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    function Widget({ action }) {
      useEffect(() => { hydrated() }, [])
      return createElement('button', { onClick: () => action().catch(() => {}) }, 'save')
    }
    async function verify() {
      const container = document.querySelector('main')
      const caller = new AbortController()
      const release = await hydrateRscNextIsland(container, fragment, caller.signal, {
        loadBuild: () => ({ clientModules: { widget: () => ({ default: Widget }) } }),
      })
      await ready
      container.querySelector('button').click()
      const signal = await pending
      release()
      release()
      document.querySelector('output').textContent = JSON.stringify({
        requestAborted: signal.aborted, callerAborted: caller.signal.aborted, rootCleared: !container.hasChildNodes(),
      })
    }
    void verify().catch(error => { document.querySelector('output').textContent = String(error) })
  `, JSON.stringify({ requestAborted: true, callerAborted: false, rootCleared: true }))
})

test('navigation replays isolated Flight bytes without native AbortSignal.any', { timeout: 15_000 }, async t => {
  await assertBrowserOutput(t, '<main></main>', `
        import { useEffect } from 'react'
        import { mountRscNextIsland } from './dist/browser.js'

        const row = '1:I["widgets/build/widget",[],"default",1]\\n2:o1,A0:["$","$L1",null,{"bytes":"$2"}]\\n'
        const length = new TextEncoder().encode(row).byteLength
        const source = new Uint8Array(4096).subarray(32, 32 + length)
        new TextEncoder().encodeInto(row, source)
        const byteIndex = row.indexOf('o1,A') + 3
        const flight = new ReadableStream({
          start(controller) {
            controller.enqueue(source)
            controller.close()
          },
        })
        const fragment = {
          kind: 'navigation', id: 'widget', mode: 'production', flight,
          browserBuild: { moduleId: 'widgets', buildId: 'build', url: '/index.mjs' },
        }
        let report
        function Widget({ bytes }) {
          useEffect(() => {
            report(bytes[0])
            bytes[0] = 90
          }, [bytes])
          return null
        }
        const container = document.querySelector('main')
        const options = { loadBuild: () => ({ clientModules: { widget: () => ({ default: Widget }) } }) }
        async function mount() {
          const value = new Promise(resolve => { report = resolve })
          const unmount = await mountRscNextIsland(container, fragment, new AbortController().signal, options)
          try { return await value } finally { unmount() }
        }
        async function verify() {
          const initial = await mount()
          const sourceAfterMount = source[byteIndex]
          source[byteIndex] = 66
          const replay = await mount()
          document.querySelector('output').textContent = JSON.stringify([initial, sourceAfterMount, replay])
        }
        void verify().catch(error => { document.querySelector('output').textContent = String(error) })
  `, '[65,65,65]')
})
