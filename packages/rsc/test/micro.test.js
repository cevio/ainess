import assert from 'node:assert/strict'
import test from 'node:test'
import { createMicroClient } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { rpcPayloadLimit, RpcError, RpcPeer, RpcServer } from '@ainess/rpc'
import { createRscRenderer, RscRenderError } from '@ainess/rsc'
import { createMicroRscRenderer, createRscRpcMethod } from '@ainess/rsc/micro'

const host = '127.0.0.1'
const service = 'rsc.catalog.v1'
const target = { moduleId: 'catalog', buildId: 'v1', entryId: 'detail' }

function gate() {
  let open = () => {}
  const promise = new Promise(resolve => { open = () => resolve(undefined) })
  return { promise, open }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {import('../src/renderer.js').RscRenderer} renderer
 * @param {string} [method]
 */
async function startTransport(t, renderer, method) {
  const directory = await RegistryServer.listen({ host, port: 0 })
  t.after(() => directory.close())
  const registry = await RegistryClient.connect(directory.address)
  t.after(() => registry.close())
  const server = await RpcServer.listen({ host, port: 0, methods: [createRscRpcMethod(renderer, { method })] })
  t.after(() => server.close())
  await registry.discovery.register({ ...server.address, services: [service] })
  const micro = createMicroClient({ discovery: registry.discovery })
  t.after(() => micro.close())
  return { server, renderer: createMicroRscRenderer(micro, { service, method, firstResponseTimeoutMs: 2_000 }) }
}

test('Micro delivers a render request and streams large Flight chunks through Registry and TCP', {
  timeout: 5_000,
}, async t => {
  const largeChunk = Buffer.alloc(rpcPayloadLimit() + 9, 0x42)
  let closes = 0
  const request = { target, input: { slug: '表单', tags: [null, true, 5] }, context: { viewer: 'reader' } }
  const { renderer } = await startTransport(t, {
    async render({ signal, ...received }) {
      assert.deepEqual(received, request)
      assert.ok(signal instanceof AbortSignal)
      return {
        flight: (async function* () {
          yield largeChunk
          yield Uint8Array.of(0, 255)
        })(),
        async close() { closes++ },
      }
    },
  }, 'catalog.render')

  const stream = await renderer.render(request)
  const chunks = []
  for await (const chunk of stream.flight) chunks.push(chunk)
  assert.throws(() => stream.flight[Symbol.asyncIterator](), /already been consumed/)
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([largeChunk, Uint8Array.of(0, 255)]))
  await stream.close()
  await stream.close()
  assert.equal(closes, 1)
})

test('returning a Micro Flight stream closes a pending remote renderer and leaves the service usable', {
  timeout: 5_000,
}, async t => {
  const waiting = gate()
  const closed = gate()
  const releaseRead = gate()
  let calls = 0
  let closes = 0
  let cancelled = false
  const { renderer } = await startTransport(t, {
    async render({ signal }) {
      const call = ++calls
      return {
        flight: (async function* () {
          yield Uint8Array.of(call)
          if (call === 1) {
            waiting.open()
            await releaseRead.promise
          }
        })(),
        async close() {
          closes++
          if (call === 1) {
            cancelled = signal?.aborted ?? false
            releaseRead.open()
            closed.open()
          }
        },
      }
    },
  })

  const request = { target, input: null, context: null }
  const first = await renderer.render(request)
  for await (const chunk of first.flight) {
    assert.deepEqual(Buffer.from(chunk), Buffer.of(1))
    await waiting.promise
    break
  }
  await closed.promise
  await first.close()
  assert.equal(cancelled, true)
  assert.equal(closes, 1)

  const second = await renderer.render(request)
  for await (const chunk of second.flight) assert.deepEqual(Buffer.from(chunk), Buffer.of(2))
  await second.close()
  assert.equal(closes, 2)
})

test('a caller abort cancels an unanswered remote Flight read', { timeout: 5_000 }, async t => {
  const waiting = gate()
  const closed = gate()
  const { renderer } = await startTransport(t, {
    async render({ signal }) {
      return {
        flight: (async function* () {
          waiting.open()
          await closed.promise
          yield Uint8Array.of(1)
        })(),
        async close() {
          assert.ok(signal?.aborted)
          closed.open()
        },
      }
    },
  })

  const caller = new AbortController()
  const request = { target, input: null, context: null, signal: caller.signal }
  const stream = await renderer.render(request)
  const pending = stream.flight[Symbol.asyncIterator]().next()
  const rejected = assert.rejects(pending, { code: 'CANCELLED' })
  await waiting.promise
  caller.abort()
  await rejected
  await closed.promise
  await stream.close()
})

test('Micro rejects invalid and oversized request envelopes before the render handler', { timeout: 5_000 }, async t => {
  let calls = 0
  const { renderer, server } = await startTransport(t, {
    async render() {
      calls++
      throw new Error('unexpected renderer call')
    },
  })
  const request = { target, input: null, context: null }
  await assert.rejects(renderer.render({ ...request, input: 'x'.repeat(rpcPayloadLimit()) }), {
    code: 'INVALID_ARGUMENT',
  })
  await assert.rejects(renderer.render({ ...request, input: { value: Number.NaN } }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(renderer.render({ ...request, context: { value: undefined } }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(renderer.render({ ...request, input: new Date(0) }), { code: 'INVALID_ARGUMENT' })

  const peer = await RpcPeer.connect(server.address)
  t.after(() => peer.close())
  const invalid = [
    Uint8Array.of(0xff),
    Buffer.from(JSON.stringify({ version: 2, ...request })),
    Buffer.from(JSON.stringify({ version: 1, ...request, target: { ...target, buildId: '../v1' } })),
    Buffer.from(JSON.stringify({ version: 1, target, input: null })),
    Buffer.from(`{"version":1,"target":${JSON.stringify(target)},"input":1e999,"context":null}`),
  ]
  for (const bytes of invalid) {
    await assert.rejects(peer.stream('rsc.render', bytes).next(), { code: 'INVALID_ARGUMENT' })
  }
  assert.equal(calls, 0)
})

test('Micro reports a missing build or entry without replacing other RPC errors', { timeout: 5_000 }, async t => {
  let calls = 0
  const { renderer } = await startTransport(t, createRscRenderer({
    manifest: { moduleId: target.moduleId, buildId: target.buildId, entries: [target.entryId] },
    async render() {
      calls++
      throw new RpcError('RESOURCE_EXHAUSTED', 'fixture renderer is unavailable')
    },
  }))

  const unavailable = [{ ...target, buildId: 'stale' }, { ...target, entryId: 'missing' }]
  for (const requested of unavailable) {
    const stream = await renderer.render({ target: requested, input: null, context: null })
    await assert.rejects(stream.flight[Symbol.asyncIterator]().next(), { code: 'NOT_FOUND' })
    await stream.close()
  }
  assert.equal(calls, 0)

  const stream = await renderer.render({ target, input: null, context: null })
  await assert.rejects(stream.flight[Symbol.asyncIterator]().next(), {
    code: 'RESOURCE_EXHAUSTED', message: 'fixture renderer is unavailable',
  })
  await stream.close()
  assert.equal(calls, 1)
})

test('Micro reports a missing entry found while reading a lazy Flight stream', { timeout: 5_000 }, async t => {
  const close = t.mock.fn(async () => {})
  const { renderer } = await startTransport(t, {
    async render() {
      return {
        flight: (async function* () {
          throw new RscRenderError('ENTRY_NOT_FOUND', 'fixture entry is missing')
        })(),
        close,
      }
    },
  })

  const stream = await renderer.render({ target, input: null, context: null })
  await assert.rejects(stream.flight[Symbol.asyncIterator]().next(), {
    code: 'NOT_FOUND', message: 'fixture entry is missing',
  })
  await stream.close()
  assert.equal(close.mock.callCount(), 1)
})
