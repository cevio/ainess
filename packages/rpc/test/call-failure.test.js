import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:net'
import test from 'node:test'
import { RpcCallIdsExhaustedError, RpcError, RpcMode, RpcPeer, RpcServer } from '@ainess/rpc'
import { copyInstallation } from '../../runtime/test/copy-installation.js'
import { errorFrame, frame } from '../dist/messages.js'
import { encodeHeader, encodeHello, FrameDecoder, FrameType, HEADER_SIZE, MAX_BODY, MAX_CALL_ID } from '../dist/wire.js'

/** @typedef {import('@ainess/rpc').RpcCallFailure} RpcCallFailure */

/**
 * @param {import('node:test').TestContext} t
 * @param {import('@ainess/rpc').RpcMethod[]} methods
 */
async function connect(t, methods) {
  const server = await RpcServer.listen({ host: '127.0.0.1', port: 0, methods })
  t.after(() => server.close())
  const peer = await RpcPeer.connect(server.address)
  t.after(() => peer.close())
  return { server, peer }
}

test('an ERROR frame reports the remote source and does not depend on the observer succeeding', {
  timeout: 5_000,
}, async t => {
  const { peer } = await connect(t, [
    {
      name: 'remote-failure',
      mode: RpcMode.Unary,
      handle() { throw new RpcError('UNAVAILABLE', 'temporarily unavailable') },
    },
    { name: 'echo', mode: RpcMode.Unary, handle: ({ data }) => data },
  ])
  /** @type {RpcCallFailure[]} */
  const failures = []
  const startedAt = performance.now()
  await assert.rejects(peer.request('remote-failure', {
    onFailure(failure) {
      failures.push(failure)
      throw new Error('observer failed')
    },
  }), error => failures.length === 1 && failures[0].error === error)
  assert.equal(failures[0].source, 'remote')
  assert.equal(failures[0].error.code, 'UNAVAILABLE')
  assert.ok(failures[0].sentAt !== undefined && failures[0].sentAt >= startedAt)
  assert.deepEqual(await peer.request('echo', Buffer.of(7)), Buffer.of(7))
})

test('preserves business errors thrown from another installation of RPC', async t => {
  const installation = await copyInstallation(t, new URL('../', import.meta.url))
  const other = /** @type {typeof import('@ainess/rpc')} */ (await import(new URL('index.js', installation).href))
  assert.notEqual(other.RpcError, RpcError)
  class OrderError extends RpcError {}
  assert.ok(new OrderError('NOT_FOUND') instanceof OrderError)
  assert.ok(!(new other.RpcError('NOT_FOUND') instanceof OrderError))

  const { peer } = await connect(t, [
    {
      name: 'business-failure', mode: RpcMode.Unary,
      handle() { throw new other.RpcError('NOT_FOUND', 'No matching order') },
    },
    {
      name: 'ordinary-error', mode: RpcMode.Unary,
      handle() { throw Object.assign(new Error('No matching order'), { name: 'RpcError', code: 'NOT_FOUND' }) },
    },
    {
      name: 'invalid-code', mode: RpcMode.Unary,
      handle() {
        // @ts-expect-error JavaScript handlers can pass an unsupported RPC code.
        throw new other.RpcError('ORDER_MISSING', 'Unsupported error code')
      },
    },
    { name: 'echo', mode: RpcMode.Unary, handle: ({ data }) => data },
  ])
  await assert.rejects(peer.request('business-failure'), { code: 'NOT_FOUND', message: 'No matching order' })
  await assert.rejects(peer.request('ordinary-error'), { code: 'INTERNAL', message: 'No matching order' })
  await assert.rejects(peer.request('invalid-code'), { code: 'INTERNAL', message: 'Unsupported error code' })

  const rejected = new other.RpcError('INVALID_ARGUMENT', 'Invalid order state')
  await assert.rejects(peer.request('echo', { beforeResponse() { throw rejected } }), error => error === rejected)
  assert.deepEqual(await peer.request('echo', Buffer.of(7)), Buffer.of(7))
})

test('recognizes local call ID exhaustion from another RPC installation without changing the wire error', async t => {
  const installation = await copyInstallation(t, new URL('../', import.meta.url))
  const other = /** @type {typeof import('@ainess/rpc')} */ (await import(new URL('index.js', installation).href))
  const { MessageModem } = /** @type {typeof import('../dist/modem.js')} */ (
    await import(new URL('modem.js', installation).href)
  )
  assert.notEqual(other.RpcCallIdsExhaustedError, RpcCallIdsExhaustedError)
  const { server, peer } = await connect(t, [
    { name: 'echo', mode: RpcMode.Unary, handle: ({ data }) => data },
    { name: 'remote-capacity', mode: RpcMode.Unary, handle() { throw new other.RpcCallIdsExhaustedError() } },
  ])
  const copiedPeer = await other.RpcPeer.connect(server.address)
  t.after(() => copiedPeer.close())
  t.mock.getter(MessageModem.prototype, 'nextCallId', () => MAX_CALL_ID + 2)

  await assert.rejects(copiedPeer.request('echo'), error =>
    error instanceof other.RpcCallIdsExhaustedError && error instanceof RpcCallIdsExhaustedError &&
    error instanceof RpcError && error.code === 'RESOURCE_EXHAUSTED')
  await assert.rejects(peer.request('remote-capacity'), error =>
    error instanceof RpcError && error.code === 'RESOURCE_EXHAUSTED' &&
    !(error instanceof RpcCallIdsExhaustedError) && !(error instanceof other.RpcCallIdsExhaustedError))
})

test('discards a successful unary response at its deadline before running response checks', async t => {
  let now = 1_000
  const { peer } = await connect(t, [{
    name: 'slow', mode: RpcMode.Unary,
    handle() { now += 1_000; return Buffer.of(42) },
  }, { name: 'echo', mode: RpcMode.Unary, handle: ({ data }) => data }])
  t.mock.method(performance, 'now', () => now)
  const failure = t.mock.fn((/** @type {RpcCallFailure} */ _failure) => {})
  const beforeResponse = t.mock.fn()
  const onResponse = t.mock.fn()
  await assert.rejects(peer.request('slow', { timeoutMs: 1_000, beforeResponse, onResponse, onFailure: failure }), {
    code: 'DEADLINE_EXCEEDED',
  })
  assert.equal(beforeResponse.mock.callCount(), 0)
  assert.equal(onResponse.mock.callCount(), 0)
  assert.equal(failure.mock.callCount(), 1)
  assert.equal(failure.mock.calls[0].arguments[0].source, 'local')
  assert.deepEqual(await peer.request('echo', Buffer.of(7)), Buffer.of(7))
})

for (const rejectResponse of [false, true]) {
  test(`preserves the response-check outcome at the deadline (${rejectResponse ? 'rejects' : 'returns'})`, async t => {
    let now = 1_000
    const { peer } = await connect(t, [{
      name: 'check', mode: RpcMode.Unary, handle: () => Buffer.of(1),
    }])
    t.mock.method(performance, 'now', () => now)
    const invalid = new RpcError('INVALID_ARGUMENT', 'Response check failed')
    await assert.rejects(peer.request('check', { timeoutMs: 1_000, beforeResponse() {
      now += 1_000
      if (rejectResponse) throw invalid
    } }), error => rejectResponse ? error === invalid : error instanceof RpcError && error.code === 'DEADLINE_EXCEEDED')
  })
}

for (const lastFrame of ['chunk', 'end', 'remote error']) {
  test(`handles a stream ${lastFrame} that arrives after the response deadline`, async t => {
    let now = 1_000
    const events = new EventEmitter()
    const { peer } = await connect(t, [{
      name: 'feed', mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        const released = once(events, 'next', { signal })
        void released.catch(() => {})
        yield Buffer.of(1)
        await released
        now += 1_000
        if (lastFrame === 'remote error') throw new RpcError('NOT_FOUND', 'Feed ended early')
        if (lastFrame === 'chunk') yield Buffer.of(2)
      },
    }])
    t.mock.method(performance, 'now', () => now)
    const failures = t.mock.fn((/** @type {RpcCallFailure} */ _failure) => {})
    const response = peer.stream('feed', { timeoutMs: 1_000, onFailure: failures })
    assert.deepEqual(await response.next(), { done: false, value: Buffer.of(1) })
    events.emit('next')
    await assert.rejects(response.next(), {
      code: lastFrame === 'remote error' ? 'NOT_FOUND' : 'DEADLINE_EXCEEDED',
    })
    assert.equal(failures.mock.callCount(), 1)
    assert.equal(failures.mock.calls[0].arguments[0].source, lastFrame === 'remote error' ? 'remote' : 'local')
    assert.equal(failures.mock.calls[0].arguments[0].responseStarted, true)
  })
}

test('an upload producer error remains local even when it rethrows a remote error', {
  timeout: 5_000,
}, async t => {
  const { peer } = await connect(t, [{
    name: 'remote-failure',
    mode: RpcMode.Unary,
    handle() { throw new RpcError('UNAVAILABLE') },
  }, {
    name: 'upload',
    mode: RpcMode.ClientStream,
    async handle({ input }) {
      for await (const _ of input) {}
      return Buffer.alloc(0)
    },
  }])
  const remoteError = await peer.request('remote-failure').catch(error => error)
  /** @type {RpcCallFailure[]} */
  const failures = []
  await assert.rejects(peer.request('upload', {
    input() { throw remoteError },
    onFailure(failure) { failures.push(failure) },
  }), error => error === remoteError)
  assert.equal(failures.length, 1)
  assert.equal(failures[0].source, 'local')
  assert.equal(failures[0].error, remoteError)
  assert.ok(failures[0].sentAt !== undefined)
})

test('cancelling an OPEN queued behind exhausted credit reports an unsent local failure', {
  timeout: 5_000,
}, async t => {
  const listener = createServer(socket => {
    socket.on('error', () => {})
    socket.resume()
    const hello = encodeHello()
    hello.writeUInt32BE(HEADER_SIZE + MAX_BODY, 4)
    const header = encodeHeader({ type: FrameType.Hello, id: 0, flags: 0, body: hello })
    socket.write(Buffer.concat([header, hello]))
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  /** @type {RpcPeer | undefined} */
  let peer
  t.after(async () => {
    await peer?.close()
    await new Promise(resolve => listener.close(() => resolve(undefined)))
  })
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  peer = await RpcPeer.connect({ host: '127.0.0.1', port: address.port })

  const draining = peer.request('x', Buffer.alloc(MAX_BODY - 2)).catch(() => {})
  const controller = new AbortController()
  /** @type {RpcCallFailure[]} */
  const failures = []
  const request = peer.request('x', {
    signal: controller.signal,
    onFailure(failure) { failures.push(failure) },
  })
  const reason = new Error('caller stopped waiting')
  controller.abort(reason)
  await assert.rejects(request, { code: 'CANCELLED', cause: reason })
  assert.equal(failures.length, 1)
  assert.equal(failures[0].source, 'local')
  assert.equal(failures[0].sentAt, undefined)
  await peer.close()
  await draining
})

test('connection close reports transport provenance for each unfinished call', { timeout: 5_000 }, async t => {
  /** @type {() => void} */
  let markStarted = () => {}
  const started = new Promise(resolve => { markStarted = () => resolve(undefined) })
  const { server, peer } = await connect(t, [{
    name: 'wait',
    mode: RpcMode.ServerStream,
    async *handle({ signal }) {
      markStarted()
      if (!signal.aborted) await once(signal, 'abort')
    },
  }])
  /** @type {RpcCallFailure[]} */
  const failures = []
  /** @type {string[]} */
  const notifications = []
  peer.onClose(() => { notifications.push('closed') })
  const iterator = peer.stream('wait', {
    onFailure(failure) {
      failures.push(failure)
      queueMicrotask(() => { notifications.push('replacement') })
    },
  })
  const finished = assert.rejects(iterator.next(), { code: 'UNAVAILABLE' })
  await started
  await server.close()
  await finished
  assert.equal(failures.length, 1)
  assert.equal(failures[0].source, 'transport')
  assert.ok(failures[0].sentAt !== undefined)
  assert.deepEqual(notifications, ['closed', 'replacement'])
})

test('a remote error after streaming data reports a started response', { timeout: 5_000 }, async t => {
  const { peer } = await connect(t, [{
    name: 'stream',
    mode: RpcMode.ServerStream,
    async *handle() {
      yield Buffer.of(42)
      throw new RpcError('UNAVAILABLE')
    },
  }])
  /** @type {RpcCallFailure[]} */
  const failures = []
  const iterator = peer.stream('stream', { onFailure(failure) { failures.push(failure) } })
  assert.deepEqual(await iterator.next(), { value: Buffer.of(42), done: false })
  await assert.rejects(iterator.next(), { code: 'UNAVAILABLE' })
  assert.equal(failures.length, 1)
  assert.equal(failures[0].source, 'remote')
  assert.equal(failures[0].responseStarted, true)
})

test('a successful unary response and an empty stream each notify exactly once', { timeout: 5_000 }, async t => {
  const { peer } = await connect(t, [
    { name: 'echo', mode: RpcMode.Unary, handle: ({ data }) => data },
    { name: 'empty', mode: RpcMode.ServerStream, async *handle() {} },
  ])
  let notifications = 0
  const response = await peer.request('echo', Buffer.of(7), {
    onResponse() {
      notifications++
      throw new Error('observer threw')
    },
  })
  assert.deepEqual(response, Buffer.of(7))
  assert.equal(notifications, 1)
  const stream = peer.stream('empty', {
    async onResponse() {
      notifications++
      throw new Error('observer rejected')
    },
  })
  assert.equal(await stream.next().then(item => item.done), true)
  assert.equal(await stream.next().then(item => item.done), true)
  assert.equal(notifications, 2)
})

test('the first stream data notifies synchronously before a following failure', { timeout: 5_000 }, async t => {
  const listener = createServer(socket => {
    socket.on('error', () => {})
    const decoder = new FrameDecoder()
    socket.on('data', chunk => {
      assert.ok(Buffer.isBuffer(chunk))
      decoder.push(chunk, ({ id, type }) => {
        if (type !== FrameType.Open) return
        const frames = [
          frame(FrameType.Data, id, Buffer.of(1)),
          frame(FrameType.Data, id, Buffer.of(2)),
          errorFrame(id, new RpcError('UNAVAILABLE')),
        ]
        socket.write(Buffer.concat(frames.flatMap(value => [encodeHeader(value), value.body])))
      })
    })
    const hello = frame(FrameType.Hello, 0, encodeHello())
    socket.write(Buffer.concat([encodeHeader(hello), hello.body]))
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  /** @type {RpcPeer | undefined} */
  let peer
  t.after(async () => {
    await peer?.close()
    await new Promise(resolve => listener.close(() => resolve(undefined)))
  })
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  peer = await RpcPeer.connect({ host: '127.0.0.1', port: address.port })

  /** @type {string[]} */
  const notifications = []
  const stream = peer.stream('stream', {
    beforeResponse() { notifications.push('check') },
    onResponse() { notifications.push('response') },
    onFailure() { notifications.push('failure') },
  })
  assert.deepEqual(await stream.next(), { value: Buffer.of(1), done: false })
  assert.deepEqual(await stream.next(), { value: Buffer.of(2), done: false })
  await assert.rejects(stream.next(), { code: 'UNAVAILABLE' })
  assert.deepEqual(notifications, ['check', 'response', 'check', 'failure'])
})

test('a response check can reject success before delivery without closing the connection', { timeout: 5_000 }, async t => {
  const { peer } = await connect(t, [
    { name: 'echo', mode: RpcMode.Unary, handle: ({ data }) => data },
    { name: 'empty', mode: RpcMode.ServerStream, async *handle() {} },
    {
      name: 'stream',
      mode: RpcMode.ServerStream,
      async *handle() {
        yield Buffer.of(1)
        yield Buffer.of(2)
      },
    },
  ])
  const rejected = new RpcError('DEADLINE_EXCEEDED')
  /** @type {RpcCallFailure[]} */
  const failures = []
  let accepted = 0
  const rejectResponse = {
    beforeResponse() { throw rejected },
    onFailure(/** @type {RpcCallFailure} */ failure) { failures.push(failure) },
    onResponse() { accepted++ },
  }
  await assert.rejects(peer.request('echo', rejectResponse), error => error === rejected)
  await assert.rejects(peer.stream('empty', rejectResponse).next(), error => error === rejected)

  let checked = 0
  const cause = new Error('response check failed')
  const stream = peer.stream('stream', {
    ...rejectResponse,
    beforeResponse() { if (++checked === 2) throw cause },
  })
  assert.deepEqual(await stream.next(), { done: false, value: Buffer.of(1) })
  await assert.rejects(stream.next(), { code: 'INTERNAL', cause })
  assert.equal(accepted, 1)
  assert.deepEqual(failures.map(({ source }) => source), ['local', 'local', 'local'])
  assert.equal(failures[2].responseStarted, true)
  assert.deepEqual(await peer.request('echo', Buffer.of(7)), Buffer.of(7))
})

test('reentrant cancellation and close in a response check prevent delivery', { timeout: 5_000 }, async t => {
  const { peer } = await connect(t, [
    { name: 'echo', mode: RpcMode.Unary, handle: ({ data }) => data },
    { name: 'stream', mode: RpcMode.ServerStream, async *handle() { yield Buffer.alloc(MAX_BODY) } },
  ])
  const controller = new AbortController()
  const reason = new Error('caller cancelled in response check')
  let accepted = 0
  const stream = peer.stream('stream', {
    signal: controller.signal,
    beforeResponse() {
      controller.abort(reason)
      throw new RpcError('DEADLINE_EXCEEDED')
    },
    onResponse() { accepted++ },
  })
  await assert.rejects(stream.next(), { code: 'CANCELLED', cause: reason })
  assert.deepEqual(await peer.request('echo', Buffer.of(5)), Buffer.of(5))

  await assert.rejects(peer.request('echo', {
    beforeResponse() { void peer.close() },
    onResponse() { accepted++ },
  }), { code: 'UNAVAILABLE' })
  assert.equal(accepted, 0)
})

test('a response observer can cancel a stream as its first data arrives', { timeout: 5_000 }, async t => {
  const { peer } = await connect(t, [
    {
      name: 'stream',
      mode: RpcMode.ServerStream,
      async *handle() {
        yield Buffer.of(7)
        yield Buffer.of(8)
      },
    },
    { name: 'echo', mode: RpcMode.Unary, handle: ({ data }) => data },
  ])
  const controller = new AbortController()
  /** @type {string[]} */
  const notifications = []
  const stream = peer.stream('stream', {
    signal: controller.signal,
    onResponse() {
      notifications.push('response')
      controller.abort()
    },
    onFailure(failure) { notifications.push(failure.error.code) },
  })
  assert.deepEqual(await stream.next(), { value: Buffer.of(7), done: false })
  await assert.rejects(stream.next(), { code: 'CANCELLED' })
  assert.deepEqual(notifications, ['response', 'CANCELLED'])
  assert.deepEqual(await peer.request('echo', Buffer.of(9)), Buffer.of(9))
})

test('terminal observers run before upload abort listeners can reenter RPC', { timeout: 5_000 }, async t => {
  const { peer } = await connect(t, [{
    name: 'upload',
    mode: RpcMode.ClientStream,
    async handle({ data, input }) {
      await input[Symbol.asyncIterator]().next()
      if (data[0]) throw new RpcError('UNAVAILABLE')
      return Buffer.of(9)
    },
  }])

  for (const shouldFail of [false, true]) {
    /** @type {string[]} */
    const order = []
    const result = peer.request('upload', Buffer.of(Number(shouldFail)), {
      async *input(signal) {
        signal.addEventListener('abort', () => { order.push('upload abort') }, { once: true })
        yield Buffer.of(1)
        if (!signal.aborted) await once(signal, 'abort')
      },
      onResponse() { order.push('response') },
      onFailure() { order.push('failure') },
    })
    if (shouldFail) await assert.rejects(result, { code: 'UNAVAILABLE' })
    else assert.deepEqual(await result, Buffer.of(9))
    assert.deepEqual(order, [shouldFail ? 'failure' : 'response', 'upload abort'])
  }
})
