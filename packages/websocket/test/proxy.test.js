import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import dns from 'node:dns'
import { EventEmitter, getEventListeners, once } from 'node:events'
import { ClientRequest, createServer, Server } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { http, httpListener } from '@ainess/http'
import { websocket, websocketListener } from '@ainess/websocket'
import { websocketHttp } from '@ainess/websocket/http'
import { Context } from '@deepseek-ai/cordis'
import WebSocket, { WebSocketServer } from 'ws'

/** @typedef {import('node:test').TestContext} TestContext */
/** @typedef {import('@ainess/websocket').WebSocketProxyDecision} Decision */
/** @typedef {Extract<Decision, { target: unknown }>['target']} Target */

const host = '127.0.0.1'
const key = 'dGhlIHNhbXBsZSBub25jZQ=='
const accept = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='
const switched = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
const accepted = `${switched}Sec-WebSocket-Accept: ${accept}\r\n`

function handshake(path = '/relay', extra = '') {
  return `GET ${path} HTTP/1.1\r\nHost: example.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`
}

/** @param {TestContext} t @param {import('@ainess/websocket').WebSocketOptions} [options] */
async function start(t, options) {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const service = await app.plugin(websocket, { closeTimeoutMs: 250, ...options }).await()
  const mount = await app.plugin(websocketHttp).await()
  const standalone = await app.plugin(websocketListener, { host, port: 0, shutdownTimeoutMs: 300 }).await()
  const shared = await app.plugin(httpListener, { host, port: 0, shutdownTimeoutMs: 300 }).await()
  const address = app.websocket.address()
  const mounted = app.http.address()
  assert.ok(address && mounted)
  return { app, service, mount, standalone, shared, port: address.port, httpPort: mounted.port }
}

/** @param {TestContext} t @param {import('node:net').Server} server @returns {Promise<Target>} */
async function listen(t, server) {
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
  })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy()
    server.close(() => resolve(undefined))
  }))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { protocol: 'ws:', hostname: host, port: address.port }
}

/** @param {TestContext} t @param {number} port @param {string | Buffer} data */
function raw(t, port, data) {
  const socket = connect(port, host)
  t.after(() => { socket.destroy() })
  const received = /** @type {Buffer[]} */ ([])
  socket.on('data', chunk => received.push(Buffer.from(chunk)))
  socket.write(data)
  return { socket, read: () => Buffer.concat(received) }
}

/** @param {TestContext} t @param {number} port @param {string | Buffer} data @param {number} status */
async function rejected(t, port, data, status) {
  const { socket, read } = raw(t, port, data)
  await once(socket, 'close', { signal: t.signal })
  const [headers, ...rest] = read().toString('latin1').split('\r\n\r\n')
  assert.match(headers, new RegExp(`^HTTP/1.1 ${status} `), headers)
  assert.deepEqual(rest, [''])
  assert.doesNotMatch(headers, /secret|set-cookie|location:|undefined/i)
  return headers
}

test('proxy precedence, registration order and untouched fallback on both listeners', { timeout: 6000 }, async t => {
  const { app, port, httpPort } = await start(t)
  for (const invalid of [null, {}, { match: true }, { match: () => true, resolve: 'invalid' }]) {
    assert.throws(() => Reflect.apply(app.websocket.proxy, app.websocket, [invalid]), TypeError)
  }
  const calls = /** @type {string[]} */ ([])
  for (const status of [403, 410]) {
    app.websocket.proxy({
      match({ pathname, requestTarget, request }) {
        assert.equal(requestTarget, request.url)
        calls.push(`${status} ${pathname}`)
        return pathname === '/relay' || (status === 410 && pathname === '/second')
      },
      resolve() { calls.push(`resolve ${status}`); return { status } },
    })
  }
  app.websocket.route('/relay/local', { onMessage: (peer, data) => peer.send(data) })
  app.websocket.route('/relay/denied', { authorize: () => ({ accept: false, status: 401 }) })
  app.http.route('GET', '/relay', ctx => { ctx.body = 'plain' })
  const fallback = /** @type {unknown[]} */ ([])
  app.http.registerUpgrade(({ socket, request, head }) => {
    fallback.push([
      request.url, request.headers.upgrade, head.toString(), socket.isPaused(), request.socket.bytesWritten,
    ])
    socket.end('HTTP/1.1 418 Teapot\r\nConnection: close\r\n\r\n')
    return true
  })
  for (const entry of [port, httpPort]) {
    const local = new WebSocket(`ws://${host}:${entry}/relay/local?x`)
    t.after(() => local.terminate())
    await once(local, 'open')
    const reply = once(local, 'message')
    local.send('local')
    assert.equal(String((await reply)[0]), 'local')
    local.close()
    await rejected(t, entry, handshake('/relay/denied'), 401)
    const plain = await fetch(`http://${host}:${entry}/relay`)
    assert.equal(plain.status, entry === port ? 404 : 200)
    await plain.text()
    assert.deepEqual(calls, [])
    await rejected(t, entry, handshake('/relay?x=1'), 403)
    await rejected(t, entry, handshake('/second'), 410)
    assert.deepEqual(calls.splice(0), ['403 /relay', 'resolve 403', '403 /second', '410 /second', 'resolve 410'])
    const miss = entry === port ? 404 : 418
    await rejected(t, entry, handshake('/relay/denied', 'Upgrade: websocket\r\n') + 'local', miss)
    await rejected(t, entry, handshake('/Miss%2f?x') + 'ahead', miss)
    await rejected(t, entry, handshake().replace('websocket', 'other') + 'data', miss)
    await rejected(t, entry, handshake('http://example.test/relay'), miss)
    await rejected(t, entry, handshake().replace('HTTP/1.1', 'HTTP/1.0'), miss)
    assert.deepEqual(calls.splice(0), ['403 /Miss%2f', '410 /Miss%2f'])
  }
  assert.deepEqual(fallback, [
    ['/relay/denied', 'websocket, websocket', 'local', false, 0],
    ['/Miss%2f?x', 'websocket', 'ahead', false, 0], ['/relay', 'other', 'data', false, 0],
    ['http://example.test/relay', 'websocket', '', false, 0], ['/relay', 'websocket', '', false, 0],
  ])
})

test('rejects malformed client upgrades before resolve or any dial', { timeout: 6000 }, async t => {
  const { app, port } = await start(t)
  const resolve = t.mock.fn(() => ({ status: 403 }))
  app.websocket.proxy({ match: () => true, resolve })
  const request = handshake()
  for (const data of [
    request.replace('GET', 'POST'), request.replace('example.test', 'user@bad'),
    request.replace('example.test', '[::1]:99999'), request.replace(key, 'abc'),
    request.replace('Version: 13', 'Version: 8'),
    request.replace('Connection: Upgrade', 'Connection: Upgrade, bad name'),
    Buffer.from(handshake('/relay', 'Sec-WebSocket-Protocol: chat\xa0\r\n'), 'latin1'),
    Buffer.from(handshake('/relay', 'Sec-WebSocket-Extensions: foo;\xa0key=value\r\n'), 'latin1'),
    ...[
      'Authorization: first\r\nAuthorization: second',
      'Sec-WebSocket-Extensions: permessage-deflate; server_max_window_bits',
      'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits=16',
      'Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover=true',
      'Host: again', 'Sec-WebSocket-Key: ' + key, 'Sec-WebSocket-Version: 13', 'Upgrade: websocket',
      'Origin: https://example.test\r\nOrigin: https://second.test', 'Origin: http://bad host',
      'Sec-WebSocket-Protocol: a, a', 'Sec-WebSocket-Protocol: bad name', 'Sec-WebSocket-Extensions: foo; =abc',
      'Connection: Origin\r\nOrigin: https://example.test', 'Content-Length: 1', 'Transfer-Encoding: chunked',
    ].map(header => handshake('/relay', header + '\r\n')),
  ]) await rejected(t, port, data, 400)
  assert.equal(resolve.mock.callCount(), 0)
})

test('invalid callbacks and decisions are terminal, reported without credentials and never dialed', {
  timeout: 6000,
}, async t => {
  const { app, port } = await start(t)
  const upstream = createServer()
  const target = await listen(t, upstream)
  const dial = t.mock.fn()
  upstream.on('connection', dial)
  const log = t.mock.method(app.logger, 'error', () => {})
  const next = t.mock.fn(() => false)
  const secret = 'secret'
  const fail = () => { throw new Error(secret) }
  const reject = () => Promise.reject(new Error(secret))
  const bad = [
    undefined, null, {}, { status: 403, target }, { status: 200 }, { status: 599.5 }, { status: 600 },
    ...['//evil', 'https://evil', '/a#b', '/a\\b', '/a\tb', '/a\x7f', '/a b', null, 1].map(requestTarget =>
      ({ target, requestTarget })),
    ...['http:', 'https:', 1].map(protocol => ({ target: { ...target, protocol } })),
    ...['bad host', 'user@host', '127.0.0.1:80', 'http://host', 'host/path', 1].map(hostname =>
      ({ target: { ...target, hostname } })),
    ...[0, 65536, 0.1, '80'].map(port => ({ target: { ...target, port } })),
    ...['cookie', ['bad name'], [1], null].map(forwardHeaders => ({ target, forwardHeaders })),
  ]
  const match = () => true
  for (const options of [
    { match: fail, resolve: fail }, { match: reject, resolve: fail }, { match: () => 1, resolve: fail },
    { match, resolve: reject }, { match, resolve: fail }, ...bad.map(decision => ({ match, resolve: () => decision })),
  ]) {
    const remove = Reflect.apply(app.websocket.proxy, app.websocket, [options])
    const fallback = app.websocket.proxy({ match: next, resolve: () => ({ status: 404 }) })
    const count = log.mock.callCount()
    await rejected(t, port, handshake('/relay?q=secret', 'Authorization: secret\r\n'), 500)
    assert.equal(log.mock.callCount(), count + 1)
    assert.doesNotMatch(String(log.mock.calls[count].arguments[0]), /secret/)
    await Promise.all([remove(), fallback()])
  }
  assert.equal(next.mock.callCount(), 0)
  assert.equal(dial.mock.callCount(), 0)
})

test('filters request headers and preserves exact request targets, handshake and negotiation', {
  timeout: 6000,
}, async t => {
  const { app, port } = await start(t)
  const server = createServer()
  const target = await listen(t, server)
  const url = '/relay/a/x%2Fy?k=1&k=2&v=&q=a+b'
  const fields = 'Origin: https://example.test\r\nSec-WebSocket-Protocol: chat, rpc\r\n' +
    'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n'
  const sent = handshake(url, fields + 'Cookie: id=1\r\nAuthorization: secret\r\nX-User: secret\r\n' +
    'X-Hop: secret\r\nKeep-Alive: secret\r\nProxy-Authorization: secret\r\nSec-WebSocket-X: secret\r\n')
    .replace('Connection: Upgrade', 'Connection: Keep-Alive, Upgrade, X-Hop')
  for (const rewrite of [false, true]) {
    const remove = app.websocket.proxy({
      match: ({ pathname }) => pathname === '/relay/a/x%2Fy',
      resolve: ({ requestTarget }) => ({
        target,
        ...rewrite && {
          requestTarget: requestTarget.slice('/relay'.length),
          forwardHeaders: [
            'CoOkIE', 'X-Hop', 'Keep-Alive', 'Host', 'Connection', 'Proxy-Authorization', 'Sec-WebSocket-X',
          ],
        },
      }),
    })
    const incoming = once(server, 'upgrade', { signal: t.signal })
    const { socket, read } = raw(t, port, sent)
    const [request, peer] = await incoming
    assert.equal(request.url, rewrite ? url.slice(6) : url)
    assert.deepEqual({ ...request.headers }, {
      host: `${host}:${target.port}`, connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-key': key, 'sec-websocket-version': '13', origin: 'https://example.test',
      'sec-websocket-protocol': 'chat, rpc', 'sec-websocket-extensions': 'permessage-deflate; client_max_window_bits',
      ...rewrite && { cookie: 'id=1' },
    })
    assert.equal(read().length, 0)
    const received = once(socket, 'data')
    peer.write(accepted + 'Sec-WebSocket-Protocol: rpc\r\nSec-WebSocket-Extensions: permessage-deflate\r\n' +
      'Set-Cookie: secret\r\nX-Internal: secret\r\n\r\n')
    await received
    const reply = read().toString()
    assert.match(reply, /101 Switching Protocols/)
    assert.match(reply, /Sec-WebSocket-Protocol: rpc/i)
    assert.match(reply, /Sec-WebSocket-Extensions: permessage-deflate/i)
    assert.doesNotMatch(reply, /secret/)
    await remove()
  }
})

test('gates 101, validates accept, selected protocol and extension offers, strips upstream errors', {
  timeout: 8000,
}, async t => {
  const { app, port } = await start(t)
  const server = createServer()
  const target = await listen(t, server)
  const resolve = t.mock.fn(() => ({ target }))
  app.websocket.proxy({ match: () => true, resolve })
  let response = ''
  const upgrades = t.mock.fn((request, peer, head) => {
    assert.equal(head.length, 0)
    peer.end(response)
  })
  server.on('upgrade', upgrades)
  const data = handshake('/relay', 'Sec-WebSocket-Protocol: chat\r\n' +
    'Sec-WebSocket-Extensions: permessage-deflate; server_max_window_bits=10\r\n') + 'secret'
  for (const code of [200, 204, 301, 302, 307, 401, 403, 404, 410, 429, 503, 599]) {
    response = `HTTP/1.1 ${code} secret\r\nLocation: http://${host}:${target.port}\r\nContent-Length: 6\r\n` +
      'Set-Cookie: secret\r\nRetry-After: 15\r\n' +
      'WWW-Authenticate: Bearer realm="test"\r\nX-Private: secret\r\n\r\nsecret'
    const reply = await rejected(t, port, data, code >= 400 ? code : 502)
    assert.equal(reply.includes('Retry-After: 15'), code === 429 || code === 503)
    assert.equal(reply.includes('WWW-Authenticate: Bearer realm="test"'), code === 401)
  }
  response = 'HTTP/1.1 401 Unauthorized\r\nConnection: WWW-Authenticate\r\nWWW-Authenticate: Basic\r\n\r\n'
  assert.doesNotMatch(await rejected(t, port, data, 401), /www-authenticate/i)
  response = 'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="unterminated\r\n\r\n'
  assert.doesNotMatch(await rejected(t, port, data, 401), /www-authenticate/i)
  const invalid = [
    switched, switched + 'Sec-WebSocket-Accept: invalid\r\n', accepted.replace('websocket', 'other'),
    accepted.replace('Connection: Upgrade', 'Connection: close'), accepted.replace('1.1', '1.0'),
    accepted + 'Sec-WebSocket-Accept: ' + accept + '\r\n', accepted + 'Content-Length: 3\r\n',
    accepted + 'Connection: Sec-WebSocket-Accept\r\n', accepted + 'Sec-WebSocket-Protocol: CHAT\r\n',
    accepted + 'Sec-WebSocket-Protocol: chat, chat\r\n',
    ...['no-such-extension', 'permessage-deflate, x', 'permessage-deflate; bogus',
      'permessage-deflate; server_max_window_bits=11',
      'permessage-deflate; server_max_window_bits=9; client_max_window_bits=8',
      'permessage-deflate; server_max_window_bits=8; server_max_window_bits=8', 'permessage-deflate; =bad',
    ].map(value => accepted + `Sec-WebSocket-Extensions: ${value}\r\n`),
  ]
  for (const headers of invalid) {
    response = headers + '\r\nsecret'
    await rejected(t, port, data, 502)
  }
  assert.equal(upgrades.mock.callCount(), 14 + invalid.length)
  assert.equal(resolve.mock.callCount(), upgrades.mock.callCount())
})

test('preserves unambiguous authentication challenges and retry hints only', { timeout: 5000 }, async t => {
  const { app, port } = await start(t)
  const server = createServer()
  const target = await listen(t, server)
  app.websocket.proxy({ match: () => true, resolve: () => ({ target }) })
  const challenge = 'Bearer realm="one, two", error=denied, Basic realm="other"'
  server.once('upgrade', (_, peer) => peer.end('HTTP/1.1 401 Unauthorized\r\n' +
    `WWW-Authenticate: ${challenge}\r\nWWW-Authenticate: Negotiate YWJjZA==\r\n` +
    'WWW-Authenticate: Basic realm="first", REALM="secret"\r\n\r\n'))
  const reply = await rejected(t, port, handshake(), 401)
  assert.ok(reply.includes('WWW-Authenticate: ' + challenge))
  assert.ok(reply.includes('WWW-Authenticate: Negotiate YWJjZA=='))
  server.once('upgrade', (_, peer) => peer.end('HTTP/1.1 503 Unavailable\r\n' +
    'Retry-After: 15\r\nRetry-After: 60\r\n\r\n'))
  assert.doesNotMatch(await rejected(t, port, handshake(), 503), /retry-after/i)
})

/** @param {TestContext} t */
async function echoServer(t) {
  const server = createServer()
  const wss = new WebSocketServer({ server, perMessageDeflate: true })
  const clients = /** @type {WebSocket[]} */ ([])
  wss.on('connection', client => {
    clients.push(client)
    client.on('error', () => {})
    client.on('message', (data, binary) => client.send(data, { binary }))
  })
  t.after(() => {
    for (const client of clients) client.terminate()
    wss.close()
  })
  return { clients, target: await listen(t, server) }
}

/** @param {TestContext} t @param {number} port @param {string} [path] */
async function open(t, port, path = '/relay') {
  const client = new WebSocket(`ws://${host}:${port}${path}`)
  client.on('error', () => {})
  t.after(() => client.terminate())
  await once(client, 'open', { signal: t.signal })
  return client
}

/** @param {WebSocket} client @param {string | Buffer} data */
async function echo(client, data) {
  const received = once(client, 'message', { signal: AbortSignal.timeout(2000) })
  client.send(data)
  const [message, binary] = await received
  assert.equal(binary, typeof data !== 'string')
  assert.deepEqual(message, Buffer.from(data))
}

test('pins each tunnel to one lookup, relays compressed fragments and control frames, isolates selective closes', {
  timeout: 8000,
}, async t => {
  const { app, port, httpPort } = await start(t, {
    heartbeatIntervalMs: 25, handshakeTimeoutMs: 350, maxPayload: 1, maxBufferedBytes: 1,
  })
  const a = await echoServer(t)
  const b = await echoServer(t)
  let selected = a
  const lookup = t.mock.fn(async () => selected.target)
  const resolve = t.mock.fn(async () => ({ target: await lookup() }))
  app.websocket.proxy({ match: () => true, resolve })
  const clients = [await open(t, port), await open(t, httpPort)]
  selected = b
  clients.push(await open(t, port), await open(t, httpPort), await open(t, port))
  assert.equal(a.clients.length, 2)
  assert.equal(b.clients.length, 3)
  const peers = [...a.clients, ...b.clients]
  const pings = t.mock.fn()
  for (const client of clients) client.on('ping', pings)
  for (let i = 0; i < clients.length; i++) {
    const client = clients[i]
    assert.equal(client.extensions, 'permessage-deflate')
    const message = once(client, 'message')
    peers[i].send('start-', { fin: false, compress: true })
    peers[i].send('end', { fin: true })
    assert.equal(String((await message)[0]), 'start-end')
    const pong = once(client, 'pong')
    const ping = once(peers[i], 'ping')
    client.ping('probe')
    assert.equal(String((await ping)[0]), 'probe')
    assert.equal(String((await pong)[0]), 'probe')
  }
  await delay(375)
  assert.equal(pings.mock.callCount(), 0)
  for (let i = 0; i < 20; i++) await echo(clients[0], Buffer.alloc(4096, i))
  assert.equal(lookup.mock.callCount(), 5)
  assert.equal(resolve.mock.callCount(), 5)
  await Promise.all([0, 2, 3].map(async index => {
    const closed = once(clients[index], 'close')
    peers[index].close(4000, `离开 ${index}`)
    const [code, reason] = await closed
    assert.equal(code, 4000)
    assert.equal(reason.toString(), `离开 ${index}`)
  }))
  for (const index of [1, 4]) {
    await echo(clients[index], 'still open')
    const closed = once(peers[index], 'close')
    clients[index].close(4001, 'client bye')
    const [code, reason] = await closed
    assert.equal(code, 4001)
    assert.equal(reason.toString(), 'client bye')
  }
})

test('relays each HTTP parser head once, before following bytes and only after a valid 101', {
  timeout: 6000,
}, async t => {
  const { app, httpPort } = await start(t)
  const server = createServer()
  const target = await listen(t, server)
  app.websocket.proxy({ match: () => true, resolve: () => ({ target }) })
  const parsed = /** @type {Buffer[]} */ ([])
  // Observe both Node HTTP parsers, independently of the bytes seen at the far end.
  for (const prototype of [Server.prototype, ClientRequest.prototype]) {
    const emit = prototype.emit
    t.mock.method(prototype, 'emit', /** @this {Server | ClientRequest} */ function (
      /** @type {string | symbol} */ event, /** @type {unknown[]} */ ...args
    ) {
      if (event === 'upgrade' && Buffer.isBuffer(args[2])) parsed.push(Buffer.from(args[2]))
      return Reflect.apply(emit, this, [event, ...args])
    })
  }
  const first = Buffer.from([0x82, 0x81, 1, 2, 3, 4, 0xff])
  const reply = Buffer.from([0x82, 0x01, 0xfe])
  const later = Buffer.from([0, 1, 2, 3, 255])
  const empty = Buffer.alloc(0)
  for (const [down, up] of [[first, empty], [empty, reply], [first, reply]]) {
    const incoming = once(server, 'upgrade', { signal: t.signal })
    const { socket, read } = raw(t, httpPort, Buffer.concat([Buffer.from(handshake()), down]))
    const [, peer, head] = await incoming
    const packets = /** @type {Buffer[]} */ ([])
    peer.on('data', (/** @type {Buffer} */ chunk) => packets.push(chunk))
    socket.write(later)
    await delay(15)
    assert.equal(head.length + packets.length, 0)
    assert.equal(read().length, 0)
    const received = once(socket, 'data')
    peer.write(Buffer.concat([Buffer.from(accepted + 'X-Private: secret\r\n\r\n'), up]))
    await received
    peer.write(later)
    const fromPeer = Buffer.concat([up, later])
    const fromClient = Buffer.concat([down, later])
    while (read().indexOf('\r\n\r\n') < 0 || read().length < read().indexOf('\r\n\r\n') + 4 + fromPeer.length ||
      Buffer.concat(packets).length < fromClient.length) await delay(5, undefined, { signal: t.signal })
    const closed = once(socket, 'close')
    peer.end()
    await closed
    assert.deepEqual(parsed.splice(0), [down, empty, up])
    const boundary = read().indexOf('\r\n\r\n') + 4
    const headers = read().subarray(0, boundary).toString()
    assert.match(headers, /^HTTP\/1\.1 101 /)
    assert.doesNotMatch(headers, /secret/)
    assert.deepEqual(read().subarray(boundary), fromPeer)
    assert.deepEqual(Buffer.concat(packets), fromClient)
  }
})

test('bounds early input before 101 and resumes in byte order under backpressure', { timeout: 7000 }, async t => {
  const { app, port } = await start(t)
  const server = createServer()
  const target = await listen(t, server)
  const sockets = /** @type {import('node:net').Socket[]} */ ([])
  app.websocket.proxy({
    match: () => true,
    resolve({ request }) { sockets.push(request.socket); return { target } },
  })
  const incoming = once(server, 'upgrade', { signal: t.signal })
  const first = Buffer.from([255, 0, 1])
  const { socket, read } = raw(t, port, Buffer.concat([Buffer.from(handshake()), first]))
  const [, peer, head] = await incoming
  const proxy = sockets[0]
  const early = Buffer.alloc(16 * proxy.readableHighWaterMark)
  for (let i = 0; i < early.length; i += 4) early.writeUInt32BE(i, i)
  const packets = /** @type {Buffer[]} */ ([])
  peer.on('data', (/** @type {Buffer} */ chunk) => packets.push(chunk))
  const paused = once(proxy, 'pause', { signal: t.signal })
  socket.write(early)
  await paused
  assert.ok(proxy.bytesRead < early.length)
  assert.equal(head.length + packets.length + read().length, 0)
  const response = once(socket, 'data', { signal: t.signal })
  peer.write(accepted + '\r\n')
  await response
  const ended = once(peer, 'end', { signal: t.signal })
  socket.end('tail')
  await ended
  assert.deepEqual(Buffer.concat(packets), Buffer.concat([first, early, Buffer.from('tail')]))
})

test('cancels ignored, late and failed decisions without holding up either entry or dialing', {
  timeout: 6500,
}, async t => {
  const { app, standalone, port, httpPort, service } = await start(t)
  const upstream = createServer()
  const target = await listen(t, upstream)
  const dial = t.mock.fn()
  upstream.on('connection', dial)
  const signals = /** @type {AbortSignal[]} */ ([])
  const completions = /** @type {Array<() => void>} */ ([])
  const rule = app.websocket.proxy({
    match: () => true,
    resolve({ signal, pathname }) {
      signals.push(signal)
      return new Promise((ok, fail) => {
        if (pathname === '/late') completions.push(() => ok({ target }))
        if (pathname === '/error') completions.push(() => fail(new Error('late')))
      })
    },
  })
  const waiting = async (/** @type {number} */ count) => {
    while (signals.length < count) await delay(2, undefined, { signal: t.signal })
  }
  for (const entry of [port, httpPort]) {
    const count = signals.length
    const { socket } = raw(t, entry, handshake())
    await waiting(count + 1)
    const aborted = once(signals[count], 'abort', { signal: AbortSignal.timeout(1000) })
    socket.end(entry === httpPort ? 'partial' : '')
    await aborted
  }
  const pending = rejected(t, port, handshake('/never'), 503)
  const late = rejected(t, httpPort, handshake('/late'), 503)
  const error = rejected(t, httpPort, handshake('/error'), 503)
  await waiting(5)
  assert.equal(new Set(signals).size, 5)
  await standalone.dispose()
  await pending
  assert.equal(signals.filter(signal => signal.aborted).length, 3)
  await Promise.all([rule(), rule(), late, error])
  assert.ok(signals.every(signal => signal.aborted))
  for (const finish of completions) finish()
  await rejected(t, httpPort, handshake(), 404)
  assert.equal(dial.mock.callCount(), 0)
  app.websocket.proxy({
    match: () => true,
    resolve({ signal }) { signals.push(signal); return new Promise(() => {}) },
  })
  const stopped = rejected(t, httpPort, handshake(), 503)
  await waiting(6)
  await service.dispose()
  await stopped
  assert.equal(signals[5].aborted, true)
})

test('reentrant removal from an abort listener joins the original cleanup', { timeout: 5000 }, async t => {
  const { app, port } = await start(t)
  const started = new EventEmitter()
  const joined = /** @type {Promise<void>[]} */ ([])
  const remove = app.websocket.proxy({
    match: () => true,
    resolve({ signal }) {
      signal.addEventListener('abort', () => joined.push(remove()), { once: true })
      started.emit('waiting')
      return new Promise(() => {})
    },
  })
  const waiting = once(started, 'waiting', { signal: t.signal })
  const request = rejected(t, port, handshake(), 503)
  await waiting
  await Promise.all([remove(), request])
  assert.ok(joined[0] instanceof Promise)
  await joined[0]
})

test('a decision revoked during validation cannot start a dial', { timeout: 5000 }, async t => {
  const { app, port } = await start(t)
  const server = createTcpServer(socket => socket.destroy())
  const target = await listen(t, server)
  const connections = t.mock.fn()
  server.on('connection', connections)
  const remove = app.websocket.proxy({
    match: () => true,
    resolve: () => ({ get target() { void remove(); return target } }),
  })
  await rejected(t, port, handshake(), 503)
  await remove()
  assert.equal(connections.mock.callCount(), 0)
})

test('the handshake deadline covers synchronous work before the timer gets a turn', { timeout: 5000 }, async t => {
  const { app, port } = await start(t, { handshakeTimeoutMs: 500 })
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  t.mock.method(app.logger, 'error', () => {})
  app.websocket.proxy({
    match: () => true,
    resolve({ pathname }) {
      if (pathname === '/throw') {
        now += 501
        throw new Error('failed after the deadline')
      }
      return { get status() { now += 501; return 403 } }
    },
  })
  for (const path of ['/throw', '/decision']) await rejected(t, port, handshake(path), 504)
})

test('shares a single deadline across lookup and the upstream response', { timeout: 5000 }, async t => {
  const { app, port } = await start(t, { handshakeTimeoutMs: 500 })
  const server = createServer()
  const target = await listen(t, server)
  const signals = /** @type {AbortSignal[]} */ ([])
  app.websocket.proxy({
    match: () => true,
    async resolve({ signal, pathname }) {
      signals.push(signal)
      if (pathname === '/never') return new Promise(() => {})
      await delay(300)
      return { target }
    },
  })
  const upstream = once(server, 'upgrade', { signal: t.signal })
  const request = rejected(t, port, handshake(), 504)
  const [, peer] = await upstream
  peer.resume()
  const closed = once(peer, 'end')
  // A timer restarted after resolve would allow this upgrade to succeed.
  const late = setTimeout(() => peer.write(accepted + '\r\n'), 375)
  try {
    await Promise.all([request, closed])
  } finally {
    clearTimeout(late)
    peer.destroy()
  }
  await rejected(t, port, handshake('/never'), 504)
  assert.ok(signals.every(signal => signal.aborted))
})

test('releases dial listeners on rejection, upgrade and cancellation', { timeout: 5000 }, async t => {
  const { app, httpPort } = await start(t)
  const server = createServer()
  const target = await listen(t, server)
  const requests = /** @type {ClientRequest[]} */ ([])
  const signals = /** @type {AbortSignal[]} */ ([])
  const dialing = channel('http.client.request.start')
  const record = (/** @type {unknown} */ event) => {
    requests.push(/** @type {{ request: ClientRequest }} */ (event).request)
  }
  dialing.subscribe(record)
  t.after(() => { dialing.unsubscribe(record) })
  const remove = app.websocket.proxy({
    match: () => true,
    resolve({ signal }) { signals.push(signal); return { target } },
  })
  server.once('upgrade', (_, peer) => peer.end('HTTP/1.1 403 Forbidden\r\n\r\n'))
  await rejected(t, httpPort, handshake(), 403)
  server.once('upgrade', (_, peer) => peer.write(accepted + '\r\n'))
  const { socket } = raw(t, httpPort, handshake())
  await once(socket, 'data', { signal: t.signal })
  const received = once(server, 'upgrade', { signal: t.signal })
  const pending = rejected(t, httpPort, handshake(), 503)
  await received
  await Promise.all([remove(), pending])
  assert.equal(requests.length, 3)
  for (const request of requests) {
    assert.ok(request.destroyed)
    assert.equal(request.listenerCount('response'), 0)
    assert.equal(request.listenerCount('upgrade'), 0)
  }
  for (const signal of signals) {
    assert.ok(signal.aborted)
    assert.equal(getEventListeners(signal, 'abort').length, 0)
  }
})

test('disposal joins pending cleanup and isolates the other rule and entry, then releases both ports', {
  timeout: 6000,
}, async t => {
  const { app, shared, standalone, port, httpPort } = await start(t)
  const { target } = await echoServer(t)
  const remove = app.websocket.proxy({ match: ({ pathname }) => pathname === '/relay', resolve: () => ({ target }) })
  const owner = await app.plugin({
    inject: ['websocket'],
    apply(ctx) {
      ctx.websocket.proxy({ match: ({ pathname }) => pathname === '/other', resolve: () => ({ target }) })
    },
  }).await()
  const both = [await open(t, port), await open(t, httpPort)]
  const local = await open(t, port, '/other')
  const mounted = await open(t, httpPort, '/other')
  const closed = both.map(client => once(client, 'close'))
  const first = remove()
  const again = remove()
  assert.ok(first instanceof Promise && again instanceof Promise)
  await Promise.all([first, again, ...closed])
  await rejected(t, port, handshake(), 404)
  await echo(local, 'one')
  await echo(mounted, 'two')
  const ended = once(mounted, 'close')
  await shared.dispose()
  await ended
  await echo(local, 'three')
  const gone = once(local, 'close')
  await owner.dispose()
  await gone
  await standalone.dispose()
  await app.plugin(websocketListener, { host, port }).await()
  await app.plugin(httpListener, { host, port: httpPort }).await()
  for (const entry of [port, httpPort]) await rejected(t, entry, handshake('/other'), 404)
})

test('cancels an in-flight TLS handshake or upstream response on disconnect and disposal', {
  timeout: 8000,
}, async t => {
  const { app, port } = await start(t)
  for (const protocol of /** @type {const} */ (['wss:', 'ws:'])) {
    for (const disconnect of [true, false]) {
      const server = createTcpServer()
      const target = { ...await listen(t, server), protocol }
      const connected = once(server, 'connection', { signal: t.signal })
      const signals = /** @type {AbortSignal[]} */ ([])
      const remove = app.websocket.proxy({
        match: () => true,
        resolve({ signal }) { signals.push(signal); return { target } },
      })
      const { socket, read } = raw(t, port, handshake())
      const closed = once(socket, 'close')
      const [peer] = await connected
      await once(peer, 'data', { signal: t.signal })
      const ended = once(peer, 'end', { signal: t.signal })
      assert.equal(read().length, 0)
      if (disconnect) socket.destroy()
      else await remove()
      await Promise.all([closed, ended])
      assert.equal(signals.length, 1)
      assert.equal(signals[0].aborted, true)
      if (!disconnect) assert.match(read().toString(), /^HTTP\/1\.1 503 /)
      await remove()
    }
  }
})

test('maps refused connections, DNS errors, failed TLS and truncated upstream responses to 502', {
  timeout: 10000,
}, async t => {
  const { app, port } = await start(t)
  const server = createTcpServer(socket => socket.once('data', () => socket.end('not HTTP\r\n')))
  const target = await listen(t, server)
  const remove = app.websocket.proxy({
    match: () => true,
    resolve: ({ pathname }) => ({
      target: pathname === '/dns' ? { ...target, hostname: 'missing.invalid' } :
        { ...target, protocol: pathname === '/tls' ? 'wss:' : 'ws:' },
    }),
  })
  for (const path of ['/tls', '/invalid']) await rejected(t, port, handshake(path), 502)
  await new Promise(resolve => server.close(resolve))
  await rejected(t, port, handshake('/refused'), 502)
  const lookup = mockDns(t)
  const incoming = once(lookup, 'lookup', { signal: t.signal })
  const failure = rejected(t, port, handshake('/dns'), 502)
  const [callback] = await incoming
  callback(Object.assign(new Error('DNS failed'), { code: 'ENOTFOUND' }))
  await failure
  await remove()
})

test('wss validates the certificate chain and hostname', { timeout: 10000 }, async () => {
  const fixture = fileURLToPath(new URL('./proxy-tls.js', import.meta.url))
  const cert = fileURLToPath(new URL('./fixtures/localhost.pem', import.meta.url))
  await promisify(execFile)(process.execPath, [fixture, '--untrusted'], {
    timeout: 4000,
    env: { ...process.env, NODE_EXTRA_CA_CERTS: undefined },
  })
  await promisify(execFile)(process.execPath, [fixture], {
    timeout: 4000,
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
  })
})

test('backpressure bounds both pipes, independent tunnels keep working, resets release their peers', {
  timeout: 10000,
}, async t => {
  const { app, port } = await start(t)
  const healthy = await echoServer(t)
  const server = createServer()
  const slow = await listen(t, server)
  const proxySockets = /** @type {import('node:net').Socket[]} */ ([])
  app.websocket.proxy({
    match: () => true,
    resolve({ request, pathname }) {
      if (pathname === '/healthy') return { target: healthy.target }
      proxySockets.push(request.socket)
      return { target: slow }
    },
  })
  const active = await open(t, port, '/healthy')
  const chunk = Buffer.alloc(64 * 1024)
  for (const downstream of [true, false]) {
    const incoming = once(server, 'upgrade', { signal: t.signal })
    const { socket } = raw(t, port, handshake())
    const [, peer] = await incoming
    const received = once(socket, 'data')
    peer.write(accepted + '\r\n')
    await received
    const sender = downstream ? peer : socket
    const receiver = downstream ? socket : peer
    const proxy = proxySockets.at(-1)
    assert.ok(proxy)
    receiver.pause()
    // Bound the producer as well. On a broken pipe this reaches the cap instead of stalling.
    let sent = 0
    let writing = true
    function flood() {
      while (writing && sent < 1024) {
        sent++
        if (!sender.write(chunk)) {
          sender.once('drain', flood)
          return
        }
      }
    }
    flood()
    await delay(100)
    assert.ok(sent < 1024, 'the sender must not drain 64 MiB into an unread tunnel')
    assert.ok(proxy.readableLength <= proxy.readableHighWaterMark + chunk.length)
    assert.ok(proxy.writableLength <= proxy.writableHighWaterMark + chunk.length)
    if (!downstream) assert.ok(proxy.isPaused())
    await echo(active, 'independent')
    writing = false
    sender.off('drain', flood)
    const closed = new Promise(resolve => sender.once('close', resolve))
    sender.on('error', () => {})
    receiver.resetAndDestroy()
    sender.resume()
    await closed
  }
  await echo(active, 'still open')
})

test('a FIN on either or both transports drains the last bytes and retires the signal', {
  timeout: 5000,
}, async t => {
  const { app, port } = await start(t)
  const server = createServer()
  const target = await listen(t, server)
  const signals = /** @type {AbortSignal[]} */ ([])
  const remove = app.websocket.proxy({
    match: () => true,
    resolve({ signal }) { signals.push(signal); return { target } },
  })
  for (const side of ['client', 'server', 'both']) {
    const incoming = once(server, 'upgrade')
    const { socket, read } = raw(t, port, handshake())
    const [, peer] = await incoming
    peer.resume()
    const opened = once(socket, 'data')
    peer.write(accepted + '\r\n')
    await opened
    const closed = once(socket, 'close', { signal: t.signal })
    const ended = once(peer, 'end', { signal: t.signal })
    if (side !== 'server') socket.end()
    if (side !== 'client') peer.end('last')
    await Promise.all([closed, ended])
    if (side === 'server') assert.ok(read().toString().endsWith('last'))
    peer.destroy()
  }
  await remove()
  assert.ok(signals.every(signal => signal.aborted))
})

test('the first match remains terminal when the callback revokes its own registration', async t => {
  const { app, port } = await start(t)
  const fallback = t.mock.fn(() => true)
  const remove = app.websocket.proxy({
    match() { void remove(); return true },
    resolve: () => ({ status: 401 }),
  })
  app.websocket.proxy({ match: fallback, resolve: () => ({ status: 403 }) })
  await rejected(t, port, handshake(), 503)
  assert.equal(fallback.mock.callCount(), 0)
})

/** @param {TestContext} t */
function mockDns(t) {
  const events = new EventEmitter()
  t.mock.method(dns, 'lookup', (
    /** @type {string} */ name, /** @type {unknown} */ options, /** @type {Function} */ callback,
  ) => {
    assert.equal(name, 'missing.invalid')
    events.emit('lookup', callback, options)
  })
  return events
}

test('cancels a dial while DNS is pending and ignores its late success', { timeout: 5000 }, async t => {
  const { app, port } = await start(t)
  const server = createServer()
  const address = await listen(t, server)
  const connections = t.mock.fn()
  server.on('connection', connections)
  const lookups = mockDns(t)
  const signals = /** @type {AbortSignal[]} */ ([])
  const remove = app.websocket.proxy({
    match: () => true,
    resolve({ signal }) {
      signals.push(signal)
      return { target: { ...address, hostname: 'missing.invalid' } }
    },
  })
  const lookup = once(lookups, 'lookup', { signal: t.signal })
  const request = rejected(t, port, handshake(), 503)
  const [callback, options] = await lookup
  await remove()
  await request
  assert.equal(signals[0].aborted, true)
  if (options.all) callback(null, [{ address: host, family: 4 }])
  else callback(null, host, 4)
  await delay(20)
  assert.equal(connections.mock.callCount(), 0)
})
