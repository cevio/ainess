import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { constants, createGzip } from 'node:zlib'
import { prepareRscHtmlScripts } from '@ainess/rsc/html'

const htmlScripts = prepareRscHtmlScripts()

test('a prepared script budget is reused with independent accounting for each document and fragment', async () => {
  const script = '<script>test()</script>'
  const prepared = prepareRscHtmlScripts({ maxDeferredScriptBytes: Buffer.byteLength(script) })
  const first = prepared.createOrderTransform()
  const second = prepared.createOrderTransform()
  const { markup, scripts } = prepared.createCollector(() => '<!--script-->')
  const source = `<body>${script}</body>`
  assert.deepEqual(await Promise.all([first, second, markup].map(async stream => {
    let result = ''
    await pipeline(Readable.from([source]), stream, async chunks => {
      for await (const chunk of chunks) result += chunk.toString()
    })
    return result
  })), [source, source, '<body><!--script--></body>'])
  assert.deepEqual(scripts, [script])
})

/**
 * @param {readonly (Buffer | string)[]} chunks
 * @param {{ maxDeferredScriptBytes?: number }} [options]
 */
async function transform(chunks, options) {
  /** @type {Buffer[]} */
  const output = []
  await pipeline(Readable.from(chunks), prepareRscHtmlScripts(options).createOrderTransform(), async source => {
    for await (const chunk of source) output.push(chunk)
  })
  return Buffer.concat(output)
}

test('a deferred script limit accepts omission and positive safe integer byte counts', () => {
  for (const value of [undefined, 1, Number.MAX_SAFE_INTEGER]) {
    assert.doesNotThrow(() => prepareRscHtmlScripts({ maxDeferredScriptBytes: value }))
  }
  for (const value of [null, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1024']) {
    assert.throws(() => Reflect.apply(prepareRscHtmlScripts, undefined, [{ maxDeferredScriptBytes: value }]), TypeError)
  }
})

test('moves all script byte sequences after body markup without reserializing UTF-8 or HTML tokens', async () => {
  const head = '\uFEFF<!DoCtYpE html>\r\n<html><head>'
  const importMap = '<ScRiPt TYPE=importmap>{"imports":{"react":"/r.mjs"}}</sCrIpT >'
  const external = '<script async src="/next.js?token=&gt;" nonce="a>b"></script>'
  const css = '<style>.x::after { content: "<script>" }</style>'
  const body = '</head><body><main data-v=">">雪😀 &lt;tag&gt;\r\n</main>'
  const literal = '<!-- <script inert></script> --><textarea><script>example</script></textarea>' +
    '<noscript><script>fallback text</script></noscript>'
  const flight = '<script nonce="x">self.__next_f.push([1,"雪😀 <script>"]);</script>'
  const json = '<script type=application/json>{"value":"é"}</script>'
  const suffix = '</bOdY ></HtMl>\r\n<!-- trailing comment -->'
  const input = Buffer.from(head + importMap + external + css + body + flight + literal + json + suffix)
  const chunks = Array.from(input, B => Buffer.of(B))
  const expected = Buffer.from(head + css + body + literal + importMap + external + flight + json + suffix)
  assert.deepEqual(await transform(chunks), expected)
})

test('emits ordinary HTML before a pending script finishes', { timeout: 2_000 }, async () => {
  const stream = htmlScripts.createOrderTransform()
  /** @type {Buffer[]} */
  const output = []
  stream.on('data', chunk => output.push(Buffer.from(chunk)))
  const ended = once(stream, 'end')
  stream.write('<body><main>first</main><script>')
  assert.equal(Buffer.concat(output).toString(), '<body><main>first</main>')
  stream.end('lastScript();</script><aside>last HTML</aside></body>')
  await ended
  const expected = '<body><main>first</main><aside>last HTML</aside><script>lastScript();</script></body>'
  assert.equal(Buffer.concat(output).toString(), expected)
})

test('streams open-element text up to an unfinished tag while preserving split UTF-8 and entities', async () => {
  const stream = htmlScripts.createOrderTransform()
  /** @type {Buffer[]} */ const output = []
  stream.on('data', chunk => output.push(Buffer.from(chunk)))
  const text = () => Buffer.concat(output).toString()
  const opening = '<main><p>今日余额为 '
  const emoji = Buffer.from('🪙')
  stream.write(opening)
  assert.equal(text(), opening)
  stream.write(emoji.subarray(0, 2))
  assert.equal(text(), opening)
  stream.write(Buffer.concat([emoji.subarray(2), Buffer.from(' &am')]))
  stream.write('p; 25 元。\r')
  stream.write('\n<scr')
  const first = opening + '🪙 &amp; 25 元。\r\n'
  assert.equal(text(), first)
  const script = '<script type="application/json">{"a":1}</script>'
  stream.write(script.slice(4) + '</p><textarea>草稿')
  assert.equal(text(), first + '</p><textarea>草稿')
  const ended = once(stream, 'end')
  stream.end('</textarea></main>')
  await ended
  assert.equal(text(), first + '</p><textarea>草稿</textarea></main>' + script)
})

test('groups available HTML tokens so streaming gzip retains normal compression', async () => {
  const html = '<body><ul>' + '<li>Hello</li>'.repeat(1_000) + '</ul></body>'
  let bytes = 0
  await pipeline(Readable.from([html]), htmlScripts.createOrderTransform(),
    createGzip({ flush: constants.Z_SYNC_FLUSH }), async source => {
      for await (const chunk of source) bytes += chunk.length
    })
  assert.ok(bytes < 1_000, `compressed HTML used ${bytes} bytes`)
})

test('the parser releases literal comparisons as text while retaining possible markup between chunks', async () => {
  const order = htmlScripts.createOrderTransform()
  /** @type {Buffer[]} */ const output = []
  order.on('data', chunk => output.push(Buffer.from(chunk)))
  const ended = once(order, 'end')
  const actual = () => Buffer.concat(output).toString()
  order.write('<p>cost < limit')
  assert.equal(actual(), '<p>cost < limit')
  order.write(' and 2 <')
  assert.equal(actual(), '<p>cost < limit and 2 ')
  order.write('3</p><textarea>literal <')
  assert.equal(actual(), '<p>cost < limit and 2 <3</p><textarea>literal ')
  order.write('x')
  assert.equal(actual(), '<p>cost < limit and 2 <3</p><textarea>literal <x')
  order.write(' > y</textarea><style>.x::after{content:"a < b"}</style><scr')
  const body = '<p>cost < limit and 2 <3</p><textarea>literal <x > y</textarea><style>.x::after{content:"a < b"}</style>'
  assert.equal(actual(), body)
  order.write('ipt>run()</scr')
  assert.equal(actual(), body)
  order.end('ipt><p>more</p>')
  await ended
  assert.equal(actual(), body + '<p>more</p><script>run()</script>')
})

test('defers scripts found after the body closer and handles fragments at EOF', async () => {
  const script = '<script type=module>boot()</script>'
  const body = '<body><main>content</main>'
  assert.equal((await transform([body, '</body>', script, '</html>'])).toString(), body + script + '</body></html>')
  assert.equal((await transform([script, '<main>fragment</main>'])).toString(), '<main>fragment</main>' + script)
  assert.equal((await transform(['<html>', script, '<p>implicit body</p></html>'])).toString(),
    '<html><p>implicit body</p>' + script + '</html>')
})

test('fails at the configured script byte limit without sending buffered scripts', { timeout: 2_000 }, async () => {
  const stream = prepareRscHtmlScripts({ maxDeferredScriptBytes: 30 }).createOrderTransform()
  /** @type {Buffer[]} */
  const chunks = []
  stream.on('data', chunk => chunks.push(Buffer.from(chunk)))
  const failed = once(stream, 'error')
  stream.write('<p>already flushed</p><script>' + 'é'.repeat(18))
  const [error] = await failed
  assert.match(error.message, /Deferred script.*30 bytes/i)
  assert.equal(Buffer.concat(chunks).toString(), '<p>already flushed</p>')
})

test('accounts for all retained script bytes at the document limit', async () => {
  const script = '<script>é</script>'
  const bytes = Buffer.byteLength(script) * 2
  const input = [script, '<aside>HTML</aside>', script]
  assert.equal((await transform(input, { maxDeferredScriptBytes: bytes })).toString(),
    '<aside>HTML</aside>' + script + script)
  await assert.rejects(transform(input, { maxDeferredScriptBytes: bytes - 1 }), RangeError)
})

test('rejects representations that cannot preserve the HTML and script boundary', async () => {
  await assert.rejects(transform(['<body><template><script>inert()</script></template></body>']), /nested script/i)
  await assert.rejects(transform(['<body><svg><script href="/wrong.js" /></svg></body>']), /nested script/i)
  await assert.rejects(transform(['<body><script>unfinished']), /unterminated script/i)
  await assert.rejects(transform(['<body></body><footer>late markup</footer>']), /after the document closing tag/i)
  await assert.rejects(transform([Buffer.of(0xc0, 0xaf)]), /UTF-8/i)
})

test('collects complete fragment scripts and streams HTML comments at their original positions', async () => {
  const { markup, scripts } = htmlScripts.createCollector(index => `<!--slot:${index}-->`)
  const external = '<SCRIPT src="/app.js" nonce="s"></SCRIPT>'
  const inline = '<script type="module">const x = "😀";</script>'
  const first = '<main><span>early</span>'
  const middle = '<textarea><script>example</script></textarea>'
  /** @type {Buffer[]} */ const chunks = []
  markup.on('data', chunk => chunks.push(chunk))
  const done = once(markup, 'end')
  markup.write(first)
  assert.equal(Buffer.concat(chunks).toString(), first)
  for (const byte of Buffer.from(external + middle + inline)) markup.write(Buffer.of(byte))
  markup.end('</main>')
  await done
  assert.equal(Buffer.concat(chunks).toString(), first + '<!--slot:0-->' + middle + '<!--slot:1--></main>')
  assert.deepEqual(scripts, [external, inline])
})

test('fragment collection enforces one byte budget across complete and pending scripts', async () => {
  const script = '<script>é</script>'
  const limitedScripts = prepareRscHtmlScripts({ maxDeferredScriptBytes: Buffer.byteLength(script) * 2 - 1 })
  const { markup } = limitedScripts.createCollector(() => '<!--script-->')
  await assert.rejects(pipeline(Readable.from([script, '<main></main>', script]), markup, async source => {
    for await (const _chunk of source) {}
  }), /Deferred script/)
})

test('a fragment marker must occupy exactly one HTML comment node', async () => {
  for (const marker of ['ordinary text', '<!-->', '<!--a--><!--b-->', '<!--script-->\n']) {
    const { markup } = htmlScripts.createCollector(() => marker)
    await assert.rejects(pipeline(Readable.from(['<script></script>']), markup, async source => {
      for await (const _chunk of source) {}
    }), /single HTML comment/)
  }
})

test('document writers can preserve script positions across independent documents', async () => {
  const original = '<body><main><script src="/one.js"></script><p>x</p><script>two()</script></main></body>'
  /** @param {string} value */
  async function withPositions(value) {
    /** @type {Buffer[]} */
    const chunks = []
    await pipeline(Readable.from([value]), htmlScripts.createOrderTransform({ preserveScriptPositions: true }),
      async source => { for await (const chunk of source) chunks.push(chunk) })
    return Buffer.concat(chunks).toString()
  }
  const html = await withPositions(original)
  const anchors = [...html.matchAll(/<!--ainess-rsc-anchor:([^>]+)-->/g)].map(match => match[1])
  const tails = [...html.matchAll(/<!--ainess-rsc-script:([^>]+)-->/g)].map(match => match[1])
  assert.equal(new Set(anchors).size, 2)
  assert.deepEqual(tails, anchors)
  assert.match(html, /<\/main><!--ainess-rsc-script:[^>]+--><script src="\/one.js"><\/script>/)
  assert.equal((await withPositions(original)).includes(anchors[0]), false)
})

test('finished HTML transforms release script buffers and abandoned tokenizer input', async t => {
  const fixture = fileURLToPath(new URL('./fixtures/html-release.mjs', import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, ['--expose-gc', fixture])
  /** @type {Record<string, number>} */
  const retained = JSON.parse(stdout)
  t.diagnostic(JSON.stringify(retained))
  for (const [state, bytes] of Object.entries(retained)) {
    assert.ok(bytes < 2 * 1024 * 1024, `${state} transforms retained ${bytes} bytes`)
  }
})
