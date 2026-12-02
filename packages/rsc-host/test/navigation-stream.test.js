import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeRscNavigation, decodeRscNavigation } from '../dist/navigation-stream.js'

const signal = new AbortController().signal
const metadata = /** @type {const} */ ({
  page: '/products', clientEntry: '/browser.js', mode: 'production', builds: [], slots: [2, 4],
  slotStyles: [[], []], totalSlots: 5,
})

function gate() {
  let release = () => {}
  const promise = new Promise(resolve => { release = () => resolve(undefined) })
  return { release, promise }
}

/** @param {AsyncIterable<Uint8Array>} bytes */
function web(bytes) {
  const iterator = bytes[Symbol.asyncIterator]()
  return new ReadableStream({
    async pull(controller) {
      const item = await iterator.next()
      if (item.done) controller.close()
      else controller.enqueue(item.value)
    },
    async cancel() { await iterator.return?.() },
  }, { highWaterMark: 0 })
}

/** @param {number[]} values */
function flight(values) {
  return { flight: (async function* () { yield Uint8Array.from(values) })(), async close() {} }
}

test('navigation multiplexes raw bytes while a different slot is still opening', { timeout: 2500 }, async () => {
  const opening = gate()
  const bytes = Uint8Array.from({ length: 190_000 }, (_, i) => i % 251)
  const small = [0, 255, 13, 10]
  const stream = encodeRscNavigation(metadata, [
    async () => { await opening.promise; return flight(small) },
    async () => flight(Array.from(bytes)),
  ], signal)
  const framed = await decodeRscNavigation(web(stream), signal, received => {
    assert.deepEqual(JSON.parse(JSON.stringify(received)), metadata)
    return async input => Buffer.from(await new Response(input).arrayBuffer()).toString('base64')
  })
  assert.equal(await framed.views[1], Buffer.from(bytes).toString('base64'))
  opening.release()
  assert.equal(await framed.views[0], Buffer.from(small).toString('base64'))
  await framed.completed
})

test('consumer abort closes in-flight slots and releases renderers that open late', { timeout: 2500 }, async () => {
  const slow = gate()
  const reading = gate()
  const releaseRead = gate()
  const lateClosed = gate()
  let closes = 0
  const stream = encodeRscNavigation(metadata, [
    async () => ({
      flight: (async function* () { reading.release(); await releaseRead.promise; yield Uint8Array.of(1) })(),
      async close() { closes++; releaseRead.release() },
    }),
    async () => {
      await slow.promise
      return { flight: (async function* () {})(), async close() { lateClosed.release() } }
    },
  ], signal)
  const controller = new AbortController()
  const result = await decodeRscNavigation(web(stream), controller.signal, () => input => new Response(input).text())
  await reading.promise
  controller.abort(new Error('route replaced'))
  await assert.rejects(result.completed, /route replaced/)
  await Promise.all(result.views.map(view => assert.rejects(view)))
  await releaseRead.promise
  assert.equal(closes, 1)
  slow.release()
  await lateClosed.promise
})

test('a truncated navigation rejects completion after the slot models resolve', async () => {
  const frames = []
  for await (const packet of encodeRscNavigation(metadata, [async () => flight([65]), async () => flight([66])], signal)) {
    frames.push(packet)
  }
  const incomplete = Buffer.concat(frames).subarray(0, -1)
  const stream = (async function* () { for (const byte of incomplete) yield Uint8Array.of(byte) })()
  const result = await decodeRscNavigation(web(stream), signal, () => input => new Response(input).text())
  assert.deepEqual(await Promise.all(result.views), ['A', 'B'])
  await assert.rejects(result.completed, /truncated/i)
})

test('a synchronous renderer setup failure ends a pending navigation read', { timeout: 1000 }, async () => {
  const reason = new Error('renderer unavailable')
  let laterOpened = false
  const iterator = encodeRscNavigation(metadata, [
    () => { throw reason }, async () => { laterOpened = true; return flight([1]) },
  ], signal)[Symbol.asyncIterator]()
  await iterator.next()
  await assert.rejects(iterator.next(), error => error === reason)
  assert.equal(laterOpened, false)
})

test('caller abort also rejects a model still loading after a valid document end', async () => {
  const pending = gate()
  const controller = new AbortController()
  const bytes = encodeRscNavigation(metadata, [async () => flight([0]), async () => flight([1])], signal)
  const result = await decodeRscNavigation(web(bytes), controller.signal, () => async input => {
    await new Response(input).arrayBuffer()
    await pending.promise
    return 'late model'
  })
  await result.completed
  controller.abort(new Error('route left'))
  pending.release()
  await Promise.all(result.views.map(view => assert.rejects(view, /route left/)))
})

test('a paused decoder bounds network read-ahead and resumes without losing Flight bytes', { timeout: 2500 }, async () => {
  const resume = gate()
  const second = gate()
  let produced = 0
  const count = 24
  const piece = new Uint8Array(64 * 1024)
  const response = encodeRscNavigation({ ...metadata, slots: [4], slotStyles: [[]] }, [
    async () => ({
      flight: (async function* () {
        for (let index = 0; index < count; index++) {
          if (++produced === 2) second.release()
          yield piece
        }
      })(),
      async close() {},
    }),
  ], signal)
  const result = await decodeRscNavigation(web(response), signal, () => async input => {
    await resume.promise
    return (await new Response(input).arrayBuffer()).byteLength
  })
  await second.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(produced <= 3, `a paused slot read ${produced} full frames`)
  resume.release()
  assert.equal(await result.views[0], piece.byteLength * count)
  await result.completed
})

test('frame size, slot ordinal, stream ends and trailing bytes are checked at the decoder boundary', async () => {
  /** @type {Uint8Array[]} */
  const valid = []
  for await (const packet of encodeRscNavigation({ ...metadata, slots: [2], slotStyles: [[]] }, [
    async () => flight([65]),
  ], signal)) valid.push(packet)
  const [metadataPacket, data, end, done] = valid
  const wrongSlot = data.slice()
  new DataView(wrongSlot.buffer).setUint32(1, 100)
  const oversized = data.slice(0, 9)
  new DataView(oversized.buffer).setUint32(5, 65_537)
  for (const tail of [[wrongSlot], [oversized], [done], [end, end], [end, done, data]]) {
    const stream = (async function* () { yield metadataPacket; yield* tail })()
    const result = await decodeRscNavigation(web(stream), signal, () => input => new Response(input).text())
    await assert.rejects(result.completed, /navigation/i)
  }
})
