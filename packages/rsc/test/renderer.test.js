import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRscRenderer } from '../dist/renderer.js'

const manifest = { moduleId: 'notes', buildId: 'v1', entries: ['note', 'summary'] }
const request = {
  target: { moduleId: manifest.moduleId, buildId: manifest.buildId, entryId: 'note' },
  input: { slug: 'hello' },
  context: { reader: 'alice' },
}

/** @param {AsyncIterable<Uint8Array>} flight */
async function collect(flight) {
  const chunks = []
  for await (const chunk of flight) chunks.push(chunk)
  return chunks
}

test('dispatches a named entry with application input and request context', async () => {
  const renderer = createRscRenderer({ manifest, async *render(call) {
    assert.deepEqual(call.target, request.target)
    assert.equal(call.input, request.input)
    assert.equal(call.context, request.context)
    yield new Uint8Array([1])
  } })

  const result = await renderer.render(request)
  assert.deepEqual(await collect(result.flight), [new Uint8Array([1])])
  await result.close()
})

test('rejects a different build and missing entries before executing application code', async () => {
  const renderer = createRscRenderer({ manifest, render() { throw new Error('unexpected execution') } })

  await assert.rejects(renderer.render({
    ...request,
    target: { ...request.target, buildId: 'v2' },
  }), { code: 'BUILD_MISMATCH' })
  await assert.rejects(renderer.render({
    ...request,
    target: { ...request.target, entryId: 'unknown' },
  }), { code: 'ENTRY_NOT_FOUND' })
})

test('stopping one Flight stream cancels only its own render', async () => {
  /** @type {AbortSignal[]} */
  const signals = []
  let released = 0
  const renderer = createRscRenderer({ manifest, render(call) {
    signals.push(call.signal)
    return (async function* () {
      try {
        yield new Uint8Array([2])
        yield new Uint8Array([3])
      } finally {
        released++
      }
    })()
  } })

  const first = await renderer.render(request)
  const second = await renderer.render(request)
  for await (const chunk of first.flight) {
    assert.deepEqual(chunk, new Uint8Array([2]))
    break
  }
  await first.close()
  assert.equal(released, 1)
  assert.equal(signals[0]?.aborted, true)
  assert.equal(signals[1]?.aborted, false)
  assert.equal((await collect(second.flight)).length, 2)
  await second.close()
  assert.equal(released, 2)
})

test('caller cancellation releases a paused local render without another read', async () => {
  const caller = new AbortController()
  let releases = 0
  const renderer = createRscRenderer({ manifest, async *render() {
    try { yield Uint8Array.of(1) } finally { releases++ }
  } })
  const result = await renderer.render({ ...request, signal: caller.signal })
  const iterator = result.flight[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).done, false)
  caller.abort(new Error('reader left'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(releases, 1)
  await assert.rejects(iterator.next(), /reader left/)
  await result.close()
  assert.equal(releases, 1)
})

test('cancellation during setup returns the late iterator before rejecting render', async () => {
  const caller = new AbortController()
  let releases = 0
  const renderer = createRscRenderer({ manifest, async render() {
    await Promise.resolve()
    return { [Symbol.asyncIterator]() {
      return {
        async next() { throw new Error('unused') },
        async return() { releases++; return { done: true, value: undefined } },
      }
    } }
  } })
  const pending = renderer.render({ ...request, signal: caller.signal })
  caller.abort(new Error('render superseded'))
  await assert.rejects(pending, /render superseded/)
  assert.equal(releases, 1)
})

test('a failed render setup aborts its request lifetime', async () => {
  let released = false
  const cause = new Error('setup failed')
  const renderer = createRscRenderer({ manifest, render({ signal }) {
    signal.addEventListener('abort', () => { released = true })
    throw cause
  } })
  await assert.rejects(renderer.render(request), error => error === cause)
  assert.equal(released, true)
})
