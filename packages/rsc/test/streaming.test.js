import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMicroClient } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { rpcPayloadLimit, RpcServer } from '@ainess/rpc'
import { createRscRenderer } from '@ainess/rsc'
import { createMicroRscRenderer, createRscRpcMethod } from '@ainess/rsc/micro'

function gate() {
  let open = () => {}
  const promise = new Promise(resolve => { open = () => resolve(undefined) })
  return { promise, open }
}

test('concurrent Flight consumers share one connection with a paused consumer', { timeout: 10_000 }, async t => {
  const firstTail = gate()
  const secondTail = gate()
  t.after(() => {
    firstTail.open()
    secondTail.open()
  })
  const buffered = gate()
  const pausedClosed = gate()
  const host = '127.0.0.1'
  const identity = { moduleId: 'catalog', buildId: 'v1' }
  const service = 'rsc.catalog.v1'
  const fastCount = 64
  const possiblePausedChunks = 256
  const fullFrame = Buffer.alloc(rpcPayloadLimit(), 0x42)
  let pausedProduced = 0
  let pausedCancelled = false
  let completedTails = 0
  let peers = 0

  const renderer = createRscRenderer({
    manifest: { ...identity, entries: ['paused', 'fast'] },
    async *render({ target, input, signal }) {
      if (target.entryId === 'paused') {
        try {
          while (pausedProduced < possiblePausedChunks) {
            if (++pausedProduced === 4) buffered.open()
            yield fullFrame
          }
        } finally {
          pausedCancelled = signal.aborted
          pausedClosed.open()
        }
        return
      }
      assert.ok(typeof input === 'number')
      yield Uint8Array.of(input)
      await (input % 2 === 0 ? firstTail.promise : secondTail.promise)
      signal.throwIfAborted()
      completedTails++
      yield Uint8Array.of(input, 0xff)
    },
  })

  const directory = await RegistryServer.listen({ host, port: 0 })
  t.after(() => directory.close())
  const registry = await RegistryClient.connect(directory.address)
  t.after(() => registry.close())
  const server = await RpcServer.listen({
    host, port: 0, methods: [createRscRpcMethod(renderer)], onPeer() { peers++ },
  })
  t.after(() => server.close())
  await registry.discovery.register({ ...server.address, services: [service] })
  const micro = createMicroClient({ discovery: registry.discovery })
  t.after(() => micro.close())
  const remote = createMicroRscRenderer(micro, { service, timeoutMs: false })

  const paused = await remote.render({ target: { ...identity, entryId: 'paused' }, input: null, context: null })
  const pausedReader = paused.flight[Symbol.asyncIterator]()
  const pausedFirst = await pausedReader.next()
  assert.equal(pausedFirst.done, false)
  assert.deepEqual(Buffer.from(pausedFirst.value), fullFrame)
  await buffered.promise

  const firstByteStart = performance.now()
  const fast = await Promise.all(Array.from({ length: fastCount }, async (_, id) => {
    const stream = await remote.render({ target: { ...identity, entryId: 'fast' }, input: id, context: null })
    const reader = stream.flight[Symbol.asyncIterator]()
    const first = await reader.next()
    assert.equal(first.done, false)
    assert.deepEqual(Buffer.from(first.value), Buffer.of(id))
    return {
      id,
      async finish() {
        const tail = await reader.next()
        assert.equal(tail.done, false)
        assert.deepEqual(Buffer.from(tail.value), Buffer.of(id, 0xff))
        assert.equal((await reader.next()).done, true)
        await stream.close()
      },
    }
  }))
  const allFirstBytesMs = performance.now() - firstByteStart
  assert.equal(completedTails, 0, 'first chunks must arrive while both producer gates remain closed')

  firstTail.open()
  await Promise.all(fast.filter(({ id }) => id % 2 === 0).map(call => call.finish()))
  assert.equal(completedTails, fastCount / 2)
  assert.equal(pausedCancelled, false)
  // Four frames fit the call window, plus the consumed frame and at most one pending producer yield.
  assert.ok(pausedProduced <= 6, `paused producer read ahead ${pausedProduced} maximum-size frames`)
  const prefetchedFrames = pausedProduced

  await paused.close()
  await pausedClosed.promise
  assert.equal(pausedCancelled, true)
  secondTail.open()
  await Promise.all(fast.filter(({ id }) => id % 2 !== 0).map(call => call.finish()))
  assert.equal(completedTails, fastCount)
  assert.equal(peers, 1)
  t.diagnostic(`${fastCount} first chunks in ${allFirstBytesMs.toFixed(1)} ms on loopback. `
    + `Paused producer yielded ${prefetchedFrames} of ${possiblePausedChunks} possible frames.`)
})
