import assert from 'node:assert/strict'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { prepareRscHtmlScripts } from '@ainess/rsc/html'
import { createElement, Suspense, use } from 'react'
import { defaultMaxInlineFlightBytes, openRscHostDocument } from '../dist/document.js'

/** @typedef {import('@ainess/rsc').RscRenderStream} RscRenderStream */

/** @param {AsyncIterable<Uint8Array>} source */
async function read(source) {
  const chunks = []
  for await (const chunk of source) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

/** @param {AsyncIterable<Uint8Array>} flight */
async function decode(flight) {
  return createElement('article', null, await read(flight))
}

/** @param {string} value @param {() => void} [close] @returns {() => Promise<RscRenderStream>} */
function render(value, close = () => {}) {
  return async () => ({
    flight: (async function* () { yield Buffer.from(value) })(),
    async close() { close() },
  })
}

function gate() {
  let open = () => {}
  const promise = new Promise(resolve => { open = () => resolve(undefined) })
  return { open: () => open(), promise }
}

const documentOptions = {
  browserBuilds: [],
  clientEntry: '/hydrate.js',
  decode,
  maxInlineFlightBytes: defaultMaxInlineFlightBytes,
  scripts: prepareRscHtmlScripts(),
  signal: new AbortController().signal,
  styles: [],
}

test('streams the layout and a ready slot while other renderers have not opened or decoded their roots', async () => {
  const release = gate()
  const ready = gate()
  let html = ''
  const document = openRscHostDocument({
    ...documentOptions,
    layout: views => createElement('main', null, createElement('h1', null, 'shell heading'), views),
    open: [
      async () => { await release.promise; return render('late opening')() },
      render('ready sibling'),
      async () => ({
        flight: (async function* () { await release.promise; yield Buffer.from('late root') })(),
        async close() { release.open() },
      }),
    ],
  })
  const reading = (async () => {
    for await (const chunk of document) {
      html += Buffer.from(chunk).toString()
      if (html.includes('ready sibling')) ready.open()
    }
  })()
  try {
    await Promise.race([ready.promise, delay(1_500, undefined, { ref: false }).then(() => {
      assert.fail('a ready sibling was blocked by another slot')
    })])
    assert.match(html, /^<!doctype html>/)
    assert.match(html, /<h1>shell heading<\/h1>/)
    assert.doesNotMatch(html, /<script\b|late opening|late root/i)
  } finally {
    release.open()
    await reading
  }
  const firstScript = html.indexOf('<script')
  for (const content of ['late opening', 'late root']) {
    const position = html.indexOf(content)
    assert.ok(position >= 0 && position < firstScript)
  }
})

test('emits HTML markup before the import map, Flight data, and hydration entry', async () => {
  /** @type {string[]} */
  const closed = []
  const html = await read(openRscHostDocument({
    ...documentOptions,
    actionPath: '/actions',
    browserBuilds: [{ moduleId: 'listing', buildId: 'v1', url: '/assets/listing/v1/browser.js' }],
    clientEntry: '/hydrate.js?"&mode=on',
    importMap: { imports: { react: '/react.js</script><malicious>' } },
    lang: 'zh-Hans',
    layout: views => createElement('main', null, views),
    nonce: '"nonce',
    open: [
      render('first', () => closed.push('a')),
      render('second', () => closed.push('b')),
    ],
    styles: ['/styles.css?foo=1&bar=2'],
    title: '<A & B>',
  }))

  const markup = html.slice(0, html.indexOf('<script'))
  assert.match(markup, /<main>/)
  assert.match(markup, /<article>first<\/article>/)
  assert.match(markup, /<article>second<\/article>/)
  assert.match(html, /<html lang="zh-Hans"><head><title>&lt;A &amp; B&gt;<\/title>/)
  assert.match(html, /<link rel="stylesheet" data-ainess-rsc-style href="\/styles\.css\?foo=1&amp;bar=2">/)
  assert.match(html, /type="importmap" nonce="&quot;nonce" id="ainess-rsc-importmap"/)
  assert.match(html, /type="module" src="\/hydrate\.js\?&quot;&amp;mode=on"/)
  assert.doesNotMatch(html, /<malicious>/)
  const data = html.match(/<script type="application\/json"[^>]*>([^<]+)<\/script>/)?.[1]
  assert.ok(data)
  const payload = JSON.parse(data)
  assert.deepEqual(payload.streams, ['Zmlyc3Q=', 'c2Vjb25k'])
  assert.equal(payload.actionPath, '/actions')
  assert.deepEqual([...closed].sort(), ['a', 'b'])
})

test('places component scripts in order after the import map and before hydration', async () => {
  const html = await read(openRscHostDocument({
    ...documentOptions,
    importMap: { imports: {} },
    layout: () => createElement('main', null,
      createElement('script', { src: '/first.js', nonce: 'app' }),
      createElement('p', null, 'last content'),
      createElement('script', { type: 'application/json', id: 'state' }, '{"ok":true}')),
    open: [],
  }))
  const tail = html.slice(html.indexOf('</main>'))
  assert.doesNotMatch(html.slice(0, html.indexOf('</main>')), /<script/i)
  const offsets = ['type="importmap"', 'src="/first.js"', 'id="state"', 'id="ainess-rsc-page"', 'src="/hydrate.js"']
    .map(token => tail.indexOf(token))
  assert.ok(offsets.every((offset, index) => offset >= 0 && (index === 0 || offset > offsets[index - 1])))
  assert.match(tail, /src="\/first.js" nonce="app"/)
})

test('limits deferred component scripts independently of the Flight budget', async () => {
  let closed = false
  await assert.rejects(read(openRscHostDocument({
    ...documentOptions,
    layout: () => createElement('script', null, 'void 0'),
    scripts: prepareRscHtmlScripts({ maxDeferredScriptBytes: 5 }),
    open: [render('ok', () => { closed = true })],
  })), /script.*5 bytes/i)
  assert.ok(closed)
})

test('the original HTML conversion failure survives simultaneous request cancellation', async () => {
  const caller = new AbortController()
  const cancel = new Error('request cancelled')
  const scripts = prepareRscHtmlScripts({ maxDeferredScriptBytes: 5 })
  const html = read(openRscHostDocument({
    ...documentOptions,
    signal: caller.signal,
    layout: () => createElement('script', null, 'void 0'),
    open: [render('ok')],
    scripts: { ...scripts, createCollector(placeholder) {
      const collector = scripts.createCollector(placeholder)
      collector.markup.once('error', () => caller.abort(cancel))
      return collector
    } },
  }))
  await assert.rejects(html, /script.*5 bytes/i)
  assert.equal(caller.signal.reason, cancel)
})

test('writes view markup while the final Flight bytes are still pending', async () => {
  const release = gate()
  const source = openRscHostDocument({
    ...documentOptions,
    async decode(flight) {
      const reader = flight[Symbol.asyncIterator]()
      const view = await reader.next()
      void (async () => { while (!(await reader.next()).done) {} })().catch(() => {})
      return createElement('article', null, Buffer.from(view.value).toString())
    },
    open: [async () => ({
      flight: (async function* () {
        yield Buffer.from('synchronously resolved view')
        await release.promise
        yield Buffer.from('late Flight')
      })(),
      async close() { release.open() },
    })],
  })[Symbol.asyncIterator]()

  try {
    let html = ''
    while (!html.includes('synchronously resolved view')) {
      const next = await source.next()
      assert.equal(next.done, false)
      html += Buffer.from(next.value).toString()
    }
    assert.doesNotMatch(html, /<script/)
    release.open()
    const tail = []
    for (;;) {
      const next = await source.next()
      if (next.done) break
      tail.push(Buffer.from(next.value))
    }
    assert.match(Buffer.concat(tail).toString(), /<script type="application\/json"/)
  } finally {
    release.open()
    await source.return?.()
  }
})

test('keeps React Suspense reveal scripts out of the page markup', async () => {
  const release = gate()
  function DeferredView() {
    use(release.promise)
    return createElement('article', null, 'resolved suspense content')
  }
  const document = openRscHostDocument({
    ...documentOptions,
    layout: views => createElement(Suspense, { fallback: 'pending' }, createElement(DeferredView), views),
    open: [render('loaded')],
    nonce: 'test-nonce',
  })
  let page = ''
  for await (const chunk of document) {
    page += Buffer.from(chunk).toString()
    if (page.includes('pending')) release.open()
  }
  const bootstrap = page.indexOf('<script')
  assert.ok(bootstrap > 0)
  assert.match(page.slice(0, bootstrap), /resolved suspense content/)
  assert.match(page.slice(0, bootstrap), /pending/)
  const scripts = [...page.matchAll(/<script\b[^>]*>/g)]
  assert.ok(scripts.length > 2, 'React must emit the instructions for revealing the late content')
  for (const [tag] of scripts) assert.match(tag, /nonce="test-nonce"/)
})

test('aborts a pending document read and releases both acquired and late render streams', async () => {
  /** @type {(value: RscRenderStream) => void} */
  let giveStream = () => {}
  const late = new Promise(resolve => { giveStream = resolve })
  const lateClosed = gate()
  const acquired = gate()
  /** @type {string[]} */
  const closed = []
  /** @type {AbortSignal | undefined} */
  let signal
  const iterator = openRscHostDocument({
    ...documentOptions,
    open: [
      renderSignal => {
        signal = renderSignal
        acquired.open()
        return render('first', () => closed.push('a'))()
      },
      () => late,
    ],
  })[Symbol.asyncIterator]()
  let received = ''
  while (!received.includes('first')) received += Buffer.from((await iterator.next()).value).toString()
  await acquired.promise
  const pending = iterator.next()
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await iterator.return?.()
  await rejected
  assert.ok(signal?.aborted)
  assert.deepEqual(closed, ['a'])
  giveStream(await render('late', () => lateClosed.open())())
  await lateClosed.promise
})

test('closing a page waiting for React Suspense releases its render streams', async t => {
  const consoleErrors = t.mock.method(console, 'error', () => {})
  const suspense = gate()
  const started = gate()
  const closed = gate()
  function DeferredView() {
    started.open()
    use(suspense.promise)
    return null
  }
  const iterator = openRscHostDocument({
    ...documentOptions,
    layout: () => createElement(Suspense, { fallback: null }, createElement(DeferredView)),
    open: [render('first', () => closed.open())],
  })[Symbol.asyncIterator]()

  assert.match(Buffer.from((await iterator.next()).value).toString(), /<!doctype html>/)
  const pending = iterator.next()
  try {
    await started.promise
    const rejected = assert.rejects(pending, { name: 'AbortError' })
    await iterator.return?.()
    await rejected
    await closed.promise
    await nextTurn()
    assert.equal(consoleErrors.mock.callCount(), 0)
  } finally {
    suspense.open()
    await iterator.return?.()
  }
})

test('aborting after the HTTP head closes the renderer while the reader is paused', async () => {
  const lifetime = new AbortController()
  const release = gate()
  let closed = 0
  const iterator = openRscHostDocument({
    ...documentOptions,
    signal: lifetime.signal,
    open: [async () => ({
      flight: (async function* () { await release.promise; yield Buffer.from('late') })(),
      async close() { closed++; release.open() },
    })],
  })[Symbol.asyncIterator]()
  try {
    assert.match(Buffer.from((await iterator.next()).value).toString(), /<!doctype html>/)
    lifetime.abort()
    await nextTurn()
    assert.equal(closed, 1)
  } finally {
    release.open()
    await iterator.return?.()
  }
  assert.equal(closed, 1)
})

test('accounts for Flight bytes across all page slots and releases every render on overflow', async () => {
  /** @type {string[]} */
  const closed = []
  const result = read(openRscHostDocument({
    ...documentOptions,
    maxInlineFlightBytes: 5,
    open: [
      render('123', () => closed.push('a')),
      render('456', () => closed.push('b')),
    ],
  }))
  await assert.rejects(result, /inline Flight limit of 5 bytes/)
  assert.deepEqual([...closed].sort(), ['a', 'b'])
})
