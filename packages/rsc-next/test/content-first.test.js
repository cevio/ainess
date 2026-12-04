import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer, get } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { brotliCompressSync, constants, createGzip, deflateSync, gzipSync } from 'node:zlib'
import { http, httpListener } from '@ainess/http'
import { Context } from '@deepseek-ai/cordis'
import { withRscNextContentFirst } from '../dist/index.js'
import { prepareRscNextRouteFragment } from '../dist/fragment.js'

/**
 * @param {import('node:test').TestContext} t
 * @param {import('@ainess/http').HttpHandler} handler
 * @param {boolean} [ordered]
 */
async function listen(t, handler, ordered = true) {
  const server = createServer()
  if (ordered) {
    const prepare = withRscNextContentFirst(() => ({ handle: handler }))
    server.on('request', (await prepare(server, handler)).handle)
  } else {
    server.on('request', handler)
  }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve(undefined))))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

const source = '<html><head><script src="/engine.js"></script></head><body><main>hello</main>' +
  '<script>start()</script></body></html>'
const ordered = '<html><head></head><body><main>hello</main>' +
  '<script src="/engine.js"></script><script>start()</script></body></html>'

test('an invalid deferred script budget throws before preparing the HTTP adapter', () => {
  const prepare = () => assert.fail('Invalid options must be rejected before preparing the HTTP adapter')
  assert.throws(() => withRscNextContentFirst(prepare, { maxDeferredScriptBytes: 0 }), TypeError)
})

test('route fragments select HTML or Flight across Next installations in each request scope', async t => {
  const installation = await mkdtemp(join(tmpdir(), 'ainess-rsc-next-installation-'))
  t.after(() => rm(installation, { recursive: true, force: true }))
  await cp(new URL('../package.json', import.meta.url), join(installation, 'package.json'))
  await cp(new URL('../dist/', import.meta.url), join(installation, 'dist'), { recursive: true })
  await symlink(new URL('../node_modules/', import.meta.url), join(installation, 'node_modules'), 'junction')
  const deployed = /** @type {typeof import('@ainess/rsc-next/fragment')} */ (
    await import(pathToFileURL(join(installation, 'dist/fragment.js')).href)
  )
  assert.notEqual(deployed.prepareRscNextRouteFragment, prepareRscNextRouteFragment)

  const row = '0:"hello"\n'
  const renderer = {
    async render(/** @type {import('@ainess/rsc').RscRenderRequest<boolean>} */ { input }) {
      if (input) throw new Error('fixture could not render')
      return { flight: (async function* () { yield Buffer.from(row) })(), async close() {} }
    },
  }
  const render = (fails = false) => deployed.prepareRscNextRouteFragment(renderer, {
    target: { moduleId: 'catalog', buildId: 'v1', entryId: 'card' },
    input: fails, context: null,
  }, { id: 'catalog' })
  const origin = await listen(t, async (request, response) => {
    await Promise.resolve()
    try {
      const fragment = await render(request.url === '/failed')
      if ('kind' in fragment) {
        const flight = await new Response(fragment.flight).text()
        response.setHeader('Content-Type', 'text/x-component')
        response.end(flight)
      } else {
        response.setHeader('Content-Type', 'text/html')
        response.end(fragment.html)
      }
    } catch (error) {
      response.statusCode = 500
      response.end(String(error))
    }
  })
  const results = await Promise.all([
    fetch(origin),
    fetch(origin, { headers: { RSC: '1' } }),
    fetch(origin, { method: 'POST', headers: { RSC: '1' } }),
    fetch(`${origin}/failed`, { headers: { RSC: '1' } }),
  ])
  assert.deepEqual(results.map(response => response.status), [200, 200, 200, 500])
  assert.deepEqual(await Promise.all(results.map(response => response.text())),
    ['hello', row, 'hello', 'Error: fixture could not render'])
  assert.ok('html' in await render())
})

/** @param {string} html @param {number} count */
function withoutPositionMarkers(html, count) {
  /** @type {string[]} */
  const anchors = []
  /** @type {string[]} */
  const scripts = []
  const markup = html.replace(/<!--ainess-rsc-(anchor|script):([^>]+)-->/g, (_match, kind, id) => {
    if (kind === 'anchor') anchors.push(id)
    else scripts.push(id)
    return ''
  })
  assert.equal(anchors.length, count)
  assert.deepEqual(scripts, anchors)
  return markup
}

test('preserves compressed HTML and clears metadata tied to the original representation', async t => {
  for (const [encoding, compress] of /** @type {const} */ ([
    ['gzip', gzipSync], ['br', brotliCompressSync], ['deflate', deflateSync],
  ])) {
    await t.test(encoding, async t => {
      const origin = await listen(t, (_request, response) => {
        const body = compress(source)
        response.writeHead(200, 'All ready', {
          'Content-Type': 'text/html; charset=UTF-8', 'Content-Encoding': encoding,
          'Content-Length': body.byteLength, ETag: '"original"', 'Content-Digest': 'sha-256=:old:', 'X-Trace': 'retained',
        })
        response.end(body)
      })
      const result = await fetch(origin)
      assert.equal(result.statusText, 'All ready')
      assert.equal(result.headers.get('content-encoding'), encoding)
      assert.equal(result.headers.get('content-length'), null)
      assert.equal(result.headers.get('etag'), null)
      assert.equal(result.headers.get('content-digest'), null)
      assert.equal(result.headers.get('x-trace'), 'retained')
      assert.equal(withoutPositionMarkers(await result.text(), 2), ordered)
    })
  }
})

test('HEAD for a transformed document omits the same representation metadata as GET', async t => {
  const origin = await listen(t, (_request, response) => {
    const body = gzipSync(source)
    response.setHeader('content-digest', 'sha-256=:original:')
    response.writeHead(200, [
      'Content-Type', 'text/html', 'Content-Encoding', 'gzip',
      'Content-Length', String(body.byteLength), 'ETag', '"original"',
    ])
    response.end(body)
  })
  const response = await fetch(origin, { method: 'HEAD' })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-encoding'), 'gzip')
  for (const name of ['content-length', 'etag', 'content-digest']) assert.equal(response.headers.get(name), null, name)
  assert.equal(await response.text(), '')
})

test('transformed HTML removes representation digests from declared and actual HTTP trailers', async t => {
  const origin = await listen(t, (request, response) => {
    const before = request.url === '/early'
    const html = request.url !== '/flight'
    const trailers = { 'Content-Digest': 'sha-256=:original:', 'X-Trace': 'retained' }
    if (before) response.addTrailers(trailers)
    response.setHeader('Trailer', 'Content-Digest')
    response.writeHead(200, [
      'Content-Type', html ? 'text/html' : 'text/x-component',
      'Trailer', 'Content-Digest, X-Trace',
    ])
    response.write(source)
    if (!before) response.addTrailers(Object.entries(trailers))
    response.end()
  })
  for (const path of ['/early', '/late', '/flight']) {
    const [response] = /** @type {[import('node:http').IncomingMessage]} */ (
      await once(get(origin + path), 'response')
    )
    const chunks = []
    for await (const chunk of response) chunks.push(chunk)
    const html = path !== '/flight'
    const body = Buffer.concat(chunks).toString()
    assert.equal(html ? withoutPositionMarkers(body, 2) : body, html ? ordered : source)
    assert.equal(response.headers.trailer, html ? 'X-Trace' : 'Content-Digest, X-Trace')
    assert.equal(response.trailers['content-digest'], html ? undefined : 'sha-256=:original:')
    assert.equal(response.trailers['x-trace'], 'retained')
  }
})

test('HTML writers can observe end immediately while the response pipeline drains', async t => {
  let ended
  const origin = await listen(t, (_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end(source)
    ended = response.writableEnded
  })
  assert.equal(withoutPositionMarkers(await (await fetch(origin)).text(), 2), ordered)
  assert.equal(ended, true)
})

test('implicit HTML commits check the media type once before the first write', async t => {
  let contentTypeReads = 0
  const origin = await listen(t, (_request, response) => {
    const getHeader = response.getHeader.bind(response)
    response.getHeader = name => {
      if (name === 'content-type') contentTypeReads++
      return getHeader(name)
    }
    response.setHeader('Content-Type', 'text/html')
    response.end(source)
  })
  assert.equal(withoutPositionMarkers(await (await fetch(origin)).text(), 2), ordered)
  assert.equal(contentTypeReads, 1)
})

test('an implicit HTML commit still lets a writeHead wrapper change the outgoing media type', async t => {
  const origin = await listen(t, (_request, response) => {
    const writeHead = response.writeHead.bind(response)
    response.writeHead = () => writeHead(200, { 'Content-Type': 'text/plain' })
    response.setHeader('Content-Type', 'text/html')
    response.end(source)
  })
  const result = await fetch(origin)
  assert.equal(result.headers.get('content-type'), 'text/plain')
  assert.equal(await result.text(), source)
})

test('HTML preserves the first response and native callbacks when writers end or write again', async t => {
  for (const method of ['end with data', 'write', 'end without data', 'end after flush']) {
    /** @param {boolean} ordered */
    async function observe(ordered) {
      /** @type {string[]} */ const events = []
      let returned = false
      const origin = await listen(t, (_request, response) => {
        response.setHeader('Content-Type', 'text/html')
        response.on('error', error => events.push('error ' + /** @type {NodeJS.ErrnoException} */ (error).code))
        response.once('finish', () => events.push('finish'))
        /** @param {NodeJS.ErrnoException | null} [error] */
        const second = error => events.push('second ' + (error?.code ?? 'ok'))
        response.end('<main>first response</main>', () => {
          assert.equal(response.finished, true, 'end callback must follow the native end')
          events.push('first')
          if (method === 'end after flush') response.end(second)
        })
        assert.equal(response.writableEnded, true)
        if (method === 'write') returned = response.write('extra', second)
        else if (method === 'end with data') returned = response.end('extra', second) === response
        else if (method === 'end without data') returned = response.end(second) === response
      }, ordered)
      const body = await (await fetch(origin)).text()
      await new Promise(resolve => setImmediate(resolve))
      return { body, returned, events }
    }
    await t.test(method, async () => {
      const native = await observe(false)
      const ordered = await observe(true)
      assert.equal(ordered.body, '<main>first response</main>')
      assert.equal(ordered.returned, native.returned)
      assert.deepEqual(ordered.events, native.events)
    })
  }
})

test('a pipelined HTML response keeps its native prefinish and finish events on socket flush', async t => {
  /** @type {string[]} */ const events = []
  let releaseFirst = () => {}
  const origin = await listen(t, (request, response) => {
    if (request.url === '/first') {
      releaseFirst = () => { response.end('FIRST') }
      return
    }
    response.setHeader('content-type', 'text/html')
    response.on('prefinish', () => events.push('prefinish'))
    response.on('finish', () => events.push('finish'))
    response.end('<main>SECOND</main>', () => events.push('end callback'))
    assert.equal(response.writableEnded, true)
    assert.equal(response.finished, false)
    assert.deepEqual(events, [])
    releaseFirst()
  })
  const client = connect(Number(new URL(origin).port), '127.0.0.1')
  client.write('GET /first HTTP/1.1\r\nHost: localhost\r\n\r\n' +
    'GET /second HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
  let wire = ''
  for await (const chunk of client.setEncoding('utf8')) wire += chunk
  assert.match(wire, /FIRST[\s\S]+<main>SECOND<\/main>/)
  assert.equal(events[0], 'prefinish')
  assert.deepEqual(events.slice(1).sort(), ['end callback', 'finish'])
})

test('ending corked HTML flushes every accumulated cork', async t => {
  const origin = await listen(t, (_request, response) => {
    response.setHeader('content-type', 'text/html')
    response.cork()
    response.cork()
    response.write('<main>first ')
    response.end('second</main>')
  })
  const response = await fetch(origin, { signal: AbortSignal.timeout(2_000) })
  assert.equal(await response.text(), '<main>first second</main>')
})

test('the first end callback receives a transport failure if the client leaves during conversion', {
  timeout: 5_000,
}, async t => {
  const compressed = gzipSync('<main>' + 'streamed logs '.repeat(250_000) + '</main>')
  /** @type {(Error | null | undefined)[]} */ const calls = []
  let completed = () => {}
  const ended = new Promise(resolve => { completed = () => resolve(undefined) })
  const origin = await listen(t, (_request, response) => {
    response.setHeader('content-type', 'text/html')
    response.setHeader('content-encoding', 'gzip')
    response.flushHeaders()
    /** @param {Error | null} [error] */
    const onEnd = error => { calls.push(error); completed() }
    response.end(compressed, onEnd)
  })
  const [response] = /** @type {[import('node:http').IncomingMessage]} */ (await once(get(origin), 'response'))
  response.destroy()
  await ended
  assert.equal(calls.length, 1)
  assert.ok(calls[0] instanceof Error)
})

test('compressed HTML writers observe the backpressure of the input they write to', async t => {
  const html = '<main>' + 'x'.repeat(256 * 1024) + '</main>'
  const buffer = gzipSync(html, { level: 0 })
  let written = 0
  let needsDrain
  const origin = await listen(t, async (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' })
    do {
      written++
    } while (response.write(buffer) && written < 8)
    needsDrain = response.writableNeedDrain
    if (needsDrain) await once(response, 'drain')
    response.end()
  })
  assert.equal(await (await fetch(origin)).text(), html.repeat(written))
  assert.equal(needsDrain, true)
})

test('emits one drain to a paused producer when the HTML pipeline accepts new input', async t => {
  const html = '<main>' + 'x'.repeat(96 * 1024) + '</main>'
  let paused = 0
  let drained = 0
  const origin = await listen(t, async (_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.on('drain', () => { drained++ })
    for (let count = 0; count < 12; count++) {
      if (!response.write(html)) {
        paused++
        await once(response, 'drain')
      }
    }
    response.end()
  })
  assert.equal(await (await fetch(origin)).text(), html.repeat(12))
  assert.ok(paused > 0)
  assert.equal(drained, paused)
})

test('passes the HTTP startup signal and binding through the prepare decorator', async () => {
  const signal = new AbortController().signal
  const bind = async () => ({ address: '127.0.0.1', family: 'IPv4', port: 38100 })
  const prepare = withRscNextContentFirst((_server, handle, startup, bindListener) => {
    assert.equal(startup, signal)
    assert.equal(bindListener, bind)
    return { handle }
  })
  await prepare(createServer(), () => {}, signal, bind)
})

test('composing a prepare hook forwards a real upgrade and disposes its owner', { timeout: 5_000 }, async t => {
  class Listener {
    #closed = false
    handle() {}
    /** @param {import('@ainess/http').HttpUpgrade} upgrade */
    onUpgrade({ request, socket, signal }) {
      if (this.#closed || request.headers.upgrade !== 'ainess-test') return false
      assert.equal(signal.aborted, false)
      socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ainess-test\r\n\r\n')
      return true
    }
    dispose() { this.#closed = true }
    get closed() { return this.#closed }
  }
  const listener = new Listener()
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const fiber = app.plugin(httpListener, { host: '127.0.0.1', port: 0, prepare: withRscNextContentFirst(() => listener) })
  await fiber.await()
  const address = app.http.address()
  assert.ok(address)
  const socket = connect(address.port, '127.0.0.1')
  t.after(() => { socket.destroy() })
  const response = text(socket)
  socket.write('GET /upgrade HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: ainess-test\r\n\r\n')
  assert.match(await response, /^HTTP\/1\.1 101 Switching Protocols\r\n/)
  await fiber.dispose()
  assert.equal(listener.closed, true)
})

test('releases available HTML while later content and deferred native scripts are pending', { timeout: 5_000 }, async t => {
  let resume = () => {}
  const done = new Promise(resolve => { resume = () => resolve(undefined) })
  t.after(() => resume())
  const origin = await listen(t, async (_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.write('<html><head><script src="/engine.js"></script></head><body><main>early')
    await done
    response.end('</main><main>late</main></body></html>')
  })
  const result = await fetch(origin)
  assert.ok(result.body)
  const reader = result.body.getReader()
  const decode = new TextDecoder()
  let html = ''
  while (!html.includes('<main>early')) {
    const chunk = await reader.read()
    assert.equal(chunk.done, false)
    html += decode.decode(chunk.value, { stream: true })
  }
  assert.doesNotMatch(html, /<script/)
  resume()
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    html += decode.decode(chunk.value, { stream: true })
  }
  html += decode.decode()
  assert.match(withoutPositionMarkers(html, 1), /<main>late<\/main><script src="\/engine.js"><\/script><\/body>/)
})

test('passes a Flight response through with its original metadata', async t => {
  const origin = await listen(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/x-component', etag: '"flight"' })
    response.end(source)
  })
  const result = await fetch(origin)
  assert.equal(result.headers.get('etag'), '"flight"')
  assert.equal(await result.text(), source)
})

test('releases early HTML while re-encoding a compressed response', { timeout: 5_000 }, async t => {
  let resume = () => {}
  const done = new Promise(resolve => { resume = () => resolve(undefined) })
  t.after(() => resume())
  const origin = await listen(t, async (_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.setHeader('Content-Encoding', 'gzip')
    const source = createGzip({ flush: constants.Z_SYNC_FLUSH })
    source.pipe(response)
    source.write('<html><head><script src="/engine.js"></script></head><body><main>early')
    await done
    source.end('</main><main>late</main></body></html>')
  })
  try {
    const response = await fetch(origin, { signal: AbortSignal.timeout(1_000) })
    assert.ok(response.body)
    const reader = response.body.getReader()
    const decode = new TextDecoder()
    let html = ''
    while (!html.includes('<main>early')) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      html += decode.decode(chunk.value, { stream: true })
    }
    assert.doesNotMatch(html, /<script/)
    resume()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      html += decode.decode(chunk.value, { stream: true })
    }
    assert.match(withoutPositionMarkers(html + decode.decode(), 1),
      /<main>late<\/main><script src="\/engine.js"><\/script><\/body>/)
  } finally {
    resume()
  }
})
