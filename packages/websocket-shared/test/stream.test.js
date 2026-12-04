import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { pumpWebSocketStream, waitWithAbort, WebSocketBufferBudget, WebSocketStreamQueue } from '@ainess/websocket-shared'

test('budgeted push reports a full queue and capacity returns once the buffered chunk is read', async () => {
  const budget = new WebSocketBufferBudget(64, 1)
  const queue = new WebSocketStreamQueue(budget)
  queue.push('first')
  assert.throws(() => queue.push('overflow'), RangeError)
  assert.deepEqual(await queue.next(), { done: false, value: 'first' })
  queue.push('next')
  queue.end()
  queue.push('after terminal')
  assert.deepEqual(await queue.next(), { done: false, value: 'next' })
  assert.deepEqual(await queue.next(), { done: true, value: undefined })
})

test('delivers chunks to concurrent readers in order and ends the remaining reads', async () => {
  const queue = new WebSocketStreamQueue()
  const chunks = [undefined, ...Array.from({ length: 2_048 }, (_, index) => index)]
  const pending = Array.from({ length: chunks.length + 2 }, () => queue.next())
  for (const chunk of chunks) queue.push(chunk)
  queue.end()
  const results = await Promise.all(pending)
  assert.deepEqual(results.slice(0, chunks.length), chunks.map(value => ({ value, done: false })))
  assert.deepEqual(results.slice(chunks.length), [
    { value: undefined, done: true },
    { value: undefined, done: true },
  ])
})

test('cancelling a blocked write releases the iterator before the write settles', { timeout: 4_000 }, async (t) => {
  const events = new EventEmitter()
  const controller = new AbortController()
  controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation(), { once: true })
  const reason = new Error('Upload stopped')
  t.after(() => { events.emit('flush') })
  /** @type {AsyncIterable<number>} */
  const source = {
    [Symbol.asyncIterator]() {
      return {
        async next() { return { value: 1, done: false } },
        async return() {
          events.emit('released')
          return { value: undefined, done: true }
        },
      }
    },
  }
  const written = once(events, 'writing')
  const wait = new AbortController()
  const timer = setTimeout(() => wait.abort(), 1_500)
  t.after(() => { clearTimeout(timer) })
  const released = once(events, 'released', { signal: wait.signal })
  const outcome = pumpWebSocketStream(source, controller.signal, async (value) => {
    assert.equal(value, 1)
    const flushed = once(events, 'flush')
    events.emit('writing')
    await flushed
  }).then(() => undefined, error => error)
  await written
  controller.abort(reason)
  await released
  assert.equal(await outcome, reason)
})

test('a cancelled stream does not start the producer', async (t) => {
  const create = t.mock.fn(() => { throw new Error('Unexpected iterator creation') })
  const source = { [Symbol.asyncIterator]: create }
  const reason = new Error('Upload never started')
  await assert.rejects(pumpWebSocketStream(source, AbortSignal.abort(reason), () => {}), reason)
  assert.equal(create.mock.callCount(), 0)
})

test('reports an independent late write failure and ignores the native cleanup cancellation', async t => {
  const controller = new AbortController()
  const { signal } = controller
  const reason = new Error('Stop streaming')
  const failure = new Error('Detached write failed')
  const events = new EventEmitter()
  const started = once(events, 'writing')
  const reported = t.mock.fn()
  const released = t.mock.fn()
  /** @type {AsyncIterable<number>} */
  const source = {
    [Symbol.asyncIterator]() {
      return {
        async next() { return { value: 1, done: false } },
        async return() {
          released()
          await delay(1_000, undefined, { signal })
          return { value: undefined, done: true }
        },
      }
    },
  }
  const running = assert.rejects(pumpWebSocketStream(source, signal, async () => {
    const writing = once(events, 'finish write')
    events.emit('writing')
    await writing
    throw failure
  }, reported), error => error === reason)
  await started
  controller.abort(reason)
  await running
  assert.equal(released.mock.callCount(), 1)
  events.emit('finish write')
  await nextTurn()
  assert.deepEqual(reported.mock.calls.map(call => call.arguments), [[failure]])
})

test('an active write failure rejects the stream without duplicate error notification', async t => {
  const signal = new AbortController().signal
  const failure = new Error('Active write failed')
  async function* produce() { yield 1 }
  const reported = t.mock.fn()
  await assert.rejects(pumpWebSocketStream(produce(), signal, async () => { throw failure }, reported), failure)
  await nextTurn()
  assert.equal(reported.mock.callCount(), 0)
})

test('shared waits cancel without AbortSignal.any', async t => {
  const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
  assert.ok(original)
  Object.defineProperty(AbortSignal, 'any', { value: undefined })
  t.after(() => { Object.defineProperty(AbortSignal, 'any', original) })

  const controller = new AbortController()
  const reason = new Error('Stream stopped')
  const waiting = waitWithAbort(new Promise(() => {}), controller.signal)
  controller.abort(reason)
  await assert.rejects(waiting, error => error === reason)
})
