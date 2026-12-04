import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMicroClient } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { rpcPayloadLimit, RpcPeer, RpcServer } from '@ainess/rpc'
import { createMicroRscFunctionInvoker, createRscFunctionRpcMethod } from '@ainess/rsc/micro'
import * as rsc from '@ainess/rsc'

const host = '127.0.0.1'
const service = 'rsc.examples.v1'
const target = { moduleId: 'examples', buildId: 'v1', functionId: 'save' }
const contentType = 'multipart/form-data; boundary=arguments'
const context = { viewer: 'reader' }

function gate() {
  let open = () => {}
  const promise = new Promise(resolve => { open = () => resolve(undefined) })
  return { promise, open }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {import('@ainess/rsc').RscFunctionInvoker} invoker
 * @param {() => void} [onPeer]
 */
async function connect(t, invoker, onPeer) {
  const directory = await RegistryServer.listen({ host, port: 0 })
  t.after(() => directory.close())
  const registry = await RegistryClient.connect(directory.address)
  t.after(() => registry.close())
  const server = await RpcServer.listen({ host, port: 0, methods: [createRscFunctionRpcMethod(invoker)], onPeer })
  t.after(() => server.close())
  await registry.discovery.register({ ...server.address, services: [service] })
  const client = createMicroClient({ discovery: registry.discovery })
  t.after(() => client.close())
  return { invoker: createMicroRscFunctionInvoker(client, { service }), server }
}

/** @param {Uint8Array} [part] */
async function* upload(part = Uint8Array.of(7)) { yield part }

test('Micro streams binary argument and Flight frames concurrently on the same call', { timeout: 5_000 }, async t => {
  const resumeUpload = gate()
  const large = Buffer.alloc(rpcPayloadLimit() + 17, 0xa5)
  let calls = 0
  let closes = 0
  const { invoker } = await connect(t, {
    async invoke({ body, signal, ...metadata }) {
      calls++
      assert.deepEqual(metadata, { target, contentType, context })
      assert.ok(signal instanceof AbortSignal)
      return {
        flight: (async function* () {
          for await (const bytes of body) yield bytes
        })(),
        async close() { closes++ },
      }
    },
  })
  const stream = await invoker.invoke({ target, contentType, context, body: {
    async *[Symbol.asyncIterator]() {
      yield Uint8Array.of(7)
      await resumeUpload.promise
      yield large
    },
  } })
  const reader = stream.flight[Symbol.asyncIterator]()
  const first = await reader.next()
  resumeUpload.open()
  assert.deepEqual(Buffer.from(first.value), Buffer.of(7))
  const chunks = []
  for (;;) {
    const part = await reader.next()
    if (part.done) break
    chunks.push(part.value)
  }
  assert.deepEqual(Buffer.concat(chunks), large)
  await stream.close()
  await stream.close()
  assert.equal(calls, 1)
  assert.equal(closes, 1)
})

test('Micro rejects invalid metadata before invocation and maps typed dispatch errors', { timeout: 5_000 }, async t => {
  let calls = 0
  const { invoker, server } = await connect(t, {
    async invoke({ target }) {
      calls++
      throw new rsc.RscFunctionError(target.buildId === 'stale' ? 'BUILD_MISMATCH' : 'INVALID_ARGUMENTS', 'artifacts')
    },
  })
  await assert.rejects(invoker.invoke({ target, contentType, context: new Date(0), body: upload() }), {
    code: 'INVALID_ARGUMENTS',
  })
  const peer = await RpcPeer.connect(server.address)
  t.after(() => peer.close())
  const invalid = Buffer.from(JSON.stringify({ version: 1, target: { ...target, functionId: '../save' }, context,
    contentType }))
  const bypass = peer.stream('rsc.invoke', invalid, { input: () => upload() })
  await assert.rejects(bypass.next(), { code: 'INVALID_ARGUMENT' })
  assert.equal(calls, 0)
  for (const [buildId, code] of [['stale', 'FUNCTION_NOT_FOUND'], ['v1', 'INVALID_ARGUMENTS']]) {
    const stream = await invoker.invoke({ target: { ...target, buildId }, contentType, context, body: upload() })
    await assert.rejects(stream.flight[Symbol.asyncIterator]().next(), { code })
    await stream.close()
  }
  assert.equal(calls, 2)
})

test('Micro keeps the Flight read failure when cleanup also fails', { timeout: 5_000 }, async t => {
  let closes = 0
  const { invoker } = await connect(t, {
    async invoke({ target }) {
      return {
        flight: (async function* () {
          if (target.functionId === 'cleanup-only') {
            yield Uint8Array.of(1)
            return
          }
          throw new rsc.RscFunctionError('INVALID_ARGUMENTS', 'An item ID is required')
        })(),
        async close() {
          closes++
          throw new Error('Micro cleanup failed')
        },
      }
    },
  })
  for (const functionId of ['cleanup-only', 'both']) {
    const stream = await invoker.invoke({ target: { ...target, functionId }, contentType, context, body: upload() })
    const reader = stream.flight[Symbol.asyncIterator]()
    if (functionId === 'cleanup-only') {
      assert.deepEqual(Buffer.from((await reader.next()).value), Buffer.of(1))
      await assert.rejects(reader.next(), { code: 'INTERNAL', message: 'Micro cleanup failed' })
    } else {
      await assert.rejects(reader.next(), { name: 'RscFunctionError', code: 'INVALID_ARGUMENTS' })
    }
    await stream.close()
  }
  assert.equal(closes, 2)
})

test('aborting a Micro function interrupts a pending argument read without replaying the call', {
  timeout: 3_000,
}, async t => {
  const pendingUpload = gate()
  const stoppedUpload = gate()
  const stoppedFlight = gate()
  let calls = 0
  const { invoker } = await connect(t, {
    async invoke({ body, signal }) {
      calls++
      return {
        flight: body,
        async close() {
          if (signal?.aborted) stoppedFlight.open()
        },
      }
    },
  })
  /** @type {AsyncIterable<Uint8Array>} */
  const body = {
    [Symbol.asyncIterator]() {
      let reads = 0
      return {
        async next() {
          if (reads++ === 0) return { done: false, value: Uint8Array.of(7) }
          pendingUpload.open()
          await stoppedUpload.promise
          return { done: true, value: undefined }
        },
        async return() {
          stoppedUpload.open()
          return { done: true, value: undefined }
        },
      }
    },
  }

  const caller = new AbortController()
  const first = await invoker.invoke({ target, contentType, context, body, signal: caller.signal })
  const reader = first.flight[Symbol.asyncIterator]()
  assert.deepEqual(Buffer.from((await reader.next()).value), Buffer.of(7))
  const rejected = assert.rejects(reader.next(), { code: 'CANCELLED' })
  await pendingUpload.promise
  caller.abort()
  await rejected
  await first.close()
  await Promise.all([stoppedUpload.promise, stoppedFlight.promise])

  const second = await invoker.invoke({ target, contentType, context, body: upload() })
  const chunks = []
  for await (const chunk of second.flight) chunks.push(chunk)
  assert.deepEqual(Buffer.concat(chunks), Buffer.of(7))
  assert.equal(calls, 2)
})

test('a paused function Flight does not delay 64 concurrent calls on its RPC connection', { timeout: 8_000 }, async t => {
  const fullFrame = Buffer.alloc(rpcPayloadLimit(), 255)
  let peers = 0
  let produced = 0
  const { invoker } = await connect(t, {
    async invoke({ body, context, signal }) {
      return {
        flight: (async function* () {
          yield* body
          if (context !== 'paused') return
          while (produced < 256) {
            signal?.throwIfAborted()
            produced++
            yield fullFrame
          }
        })(),
        async close() {},
      }
    },
  }, () => { peers++ })
  const paused = await invoker.invoke({ target, contentType, context: 'paused', body: upload() })
  try {
    const iterator = paused.flight[Symbol.asyncIterator]()
    assert.deepEqual(Buffer.from((await iterator.next()).value), Buffer.of(7))
    await Promise.all(Array.from({ length: 64 }, async (_, id) => {
      const stream = await invoker.invoke({ target, contentType, context, body: upload(Uint8Array.of(id)) })
      try {
        const chunks = []
        for await (const chunk of stream.flight) chunks.push(chunk)
        assert.deepEqual(Buffer.concat(chunks), Buffer.of(id))
      } finally {
        await stream.close()
      }
    }))
    assert.equal(peers, 1)
    assert.ok(produced <= 6, `paused producer read ahead ${produced} maximum-size frames`)
  } finally {
    await paused.close()
  }
})
