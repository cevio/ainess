import assert from 'node:assert/strict'
import test from 'node:test'
import { connectWebSocketEndpoint } from '@ainess/websocket-client'
import { decodeWebSocketFrame, encodeWebSocketFrame } from '@ainess/websocket-shared'

class TestSocket extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 3
  /** @type {TestSocket | undefined} */
  static current

  readyState = TestSocket.CONNECTING
  /** @type {import('@ainess/websocket-shared').WebSocketFrame[]} */
  sent = []

  constructor() {
    super()
    TestSocket.current = this
    queueMicrotask(() => {
      this.readyState = TestSocket.OPEN
      this.dispatchEvent(new Event('open'))
    })
  }

  /** @param {string} message */
  send(message) { this.sent.push(decodeWebSocketFrame(message)) }

  close() {
    this.readyState = TestSocket.CLOSED
    this.dispatchEvent(Object.assign(new Event('close'), { code: 1000, reason: '', wasClean: true }))
  }

  /** @param {import('@ainess/websocket-shared').WebSocketFrame} frame */
  receive(frame) {
    this.dispatchEvent(new MessageEvent('message', { data: encodeWebSocketFrame(frame) }))
  }

  lastCallId() {
    const frame = this.sent.at(-1)
    assert.ok(frame?.type === 'call')
    return frame.id
  }
}

/** @param {import('node:test').TestContext} t */
async function connect(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  assert.ok(original)
  Reflect.set(globalThis, 'WebSocket', TestSocket)
  let opened = () => {}
  const opening = new Promise(resolve => { opened = () => resolve(undefined) })
  const client = connectWebSocketEndpoint('ws://127.0.0.1/', { onOpen: opened, maxBufferedChunks: 1 })
  t.after(() => {
    client.close()
    Object.defineProperty(globalThis, 'WebSocket', original)
  })
  await opening
  const socket = TestSocket.current
  assert.ok(socket)
  let now = 1_000
  t.mock.method(performance, 'now', () => now)
  return { client, socket, expire: () => { now += 1_000 } }
}

test('rejects a named result at the deadline and leaves the connection available', async t => {
  const { client, socket, expire } = await connect(t)
  const slow = client.call('slow', undefined, { timeoutMs: 1_000 })
  const id = socket.lastCallId()
  expire()
  socket.receive({ type: 'result', id, data: 'late' })
  await assert.rejects(slow, { code: 'DEADLINE_EXCEEDED' })
  assert.deepEqual(socket.sent.at(-1), { type: 'cancel', id })
  const fast = client.call('fast')
  socket.receive({ type: 'result', id: socket.lastCallId(), data: 'ready' })
  assert.equal(await fast, 'ready')
})

test('locally cancels a named call even if another listener stops its abort event', async t => {
  const { client, socket } = await connect(t)
  const controller = new AbortController()
  controller.signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true })
  const pending = client.call('pending', undefined, { signal: controller.signal })
  void pending.catch(() => {})
  const id = socket.lastCallId()
  controller.abort()
  assert.deepEqual(socket.sent.at(-1), { type: 'cancel', id })
  await assert.rejects(pending, { code: 'CANCELLED' })
})

test('cancels a named call without AbortSignal.any', async t => {
  const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
  assert.ok(original)
  Object.defineProperty(AbortSignal, 'any', { value: undefined })
  t.after(() => { Object.defineProperty(AbortSignal, 'any', original) })

  const { client, socket } = await connect(t)
  const reason = new Error('Call cancelled')
  const controller = new AbortController()
  const pending = client.call('pending', undefined, { signal: controller.signal })
  void pending.catch(() => {})
  const id = socket.lastCallId()
  controller.abort(reason)
  assert.deepEqual(socket.sent.at(-1), { type: 'cancel', id })
  await assert.rejects(pending, { code: 'CANCELLED', cause: reason })
})

for (const frame of ['chunk', 'end']) {
  test(`rejects a named stream ${frame} at the deadline and keeps local timeout cleanup`, async t => {
    const { client, socket, expire } = await connect(t)
    const stream = client.stream('feed', undefined, { timeoutMs: 1_000 })
    const id = socket.lastCallId()
    socket.receive({ type: 'chunk', id, data: 'consumed' })
    assert.deepEqual(await stream.next(), { done: false, value: 'consumed' })
    socket.receive({ type: 'chunk', id, data: 'buffered' })
    expire()
    if (frame === 'chunk') socket.receive({ type: 'chunk', id, data: 'late' })
    else socket.receive({ type: 'end', id })
    await assert.rejects(stream.next(), { code: 'DEADLINE_EXCEEDED' })
    assert.deepEqual(socket.sent.at(-1), { type: 'cancel', id })

    const fresh = client.stream('feed')
    const freshId = socket.lastCallId()
    socket.receive({ type: 'chunk', id: freshId, data: 'next call' })
    socket.receive({ type: 'end', id: freshId })
    assert.deepEqual(await fresh.next(), { done: false, value: 'next call' })
    assert.equal((await fresh.next()).done, true)
  })
}

test('rejects a chunk whose byte count finishes at the deadline', async t => {
  const { client, socket, expire } = await connect(t)
  const stream = client.stream('feed', undefined, { timeoutMs: 1_000 })
  const id = socket.lastCallId()
  const encoder = new TextEncoder()
  const encode = encoder.encode.bind(encoder)
  const data = '跨过截止时间的分片'
  t.mock.method(TextEncoder.prototype, 'encode', (/** @type {string | undefined} */ input) => {
    const bytes = encode(input)
    if (input?.includes(data)) expire()
    return bytes
  })

  socket.receive({ type: 'chunk', id, data })
  await assert.rejects(stream.next(), { code: 'DEADLINE_EXCEEDED' })
  assert.deepEqual(socket.sent.at(-1), { type: 'cancel', id })
})

test('keeps a remote WebSocket error and drains previously buffered chunks', async t => {
  const { client, socket, expire } = await connect(t)
  const stream = client.stream('feed', undefined, { timeoutMs: 1_000 })
  const id = socket.lastCallId()
  socket.receive({ type: 'chunk', id, data: 'buffered' })
  expire()
  socket.receive({ type: 'error', id, error: { code: 'NOT_FOUND', message: 'feed expired remotely' } })
  assert.deepEqual(await stream.next(), { done: false, value: 'buffered' })
  await assert.rejects(stream.next(), { code: 'NOT_FOUND' })
  assert.equal(socket.sent.length, 1)
})
