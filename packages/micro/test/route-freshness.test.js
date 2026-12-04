import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { setImmediate as yieldToIo, setTimeout as delay } from 'node:timers/promises'
import { createMicroClient, listenMicro } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { encodeRegistryMessage, registryMethods } from '@ainess/registry-shared'
import { RpcError, RpcMode, RpcPeer, RpcServer } from '@ainess/rpc'
import { MessageModem } from '../../rpc/dist/modem.js'
import { MAX_CALL_ID } from '../../rpc/dist/wire.js'

const host = '127.0.0.1'

/** @param {import('node:test').TestContext} t */
async function connectRegistry(t) {
  const server = await RegistryServer.listen({ host, port: 0 })
  const registry = await RegistryClient.connect(server.address)
  /** @type {import('@ainess/micro').MicroServer[]} */
  const listeners = []
  t.after(async () => {
    await Promise.all(listeners.map(listener => listener.close()))
    await registry.close()
    await server.close()
  })
  /** @param {string[]} services @param {string} value */
  async function startService(services, value) {
    const onPeer = t.mock.fn()
    const listener = await listenMicro({
      host, registry, services, onPeer,
      methods: [{ name: 'read', mode: RpcMode.Unary, handle: () => new TextEncoder().encode(value) }],
    })
    listeners.push(listener)
    return { server: listener, onPeer }
  }
  return { registry, registryServer: server, startService }
}

test('refreshes a warm service by default and coalesces a migration without re-dialing an unrelated route', {
  timeout: 5000,
}, async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { registry, startService } = await connectRegistry(t)
  const original = await startService(['orders', 'billing'], 'old')
  let releaseRefresh = () => {}
  const refresh = new Promise(resolve => { releaseRefresh = () => resolve(undefined) })
  t.after(() => releaseRefresh())
  let pause = false
  const received = t.mock.fn()
  /** @type {AbortSignal | undefined} */
  let refreshSignal
  const client = createMicroClient({
    discovery: {
      async pick(query, options) {
        received(query.service)
        if (pause && query.service === 'orders') {
          refreshSignal = options?.signal
          await refresh
        }
        return registry.discovery.pick(query, options)
      },
    },
  })
  t.after(() => client.close())

  assert.equal(String(await client.request('orders', 'read')), 'old')
  now += 20_000
  assert.equal(String(await client.request('billing', 'read')), 'old')
  assert.equal(original.onPeer.mock.callCount(), 1)
  await registry.discovery.unregister({ ...original.server.address, services: ['orders'] })
  const replacement = await startService(['orders'], 'new')
  assert.deepEqual(await registry.discovery.list({ service: 'orders' }), [replacement.server.address])
  assert.equal(String(await client.request('orders', 'read')), 'old')
  assert.equal(received.mock.callCount(), 2)

  now = 30_001
  pause = true
  const abort = new AbortController()
  const waiting = [
    client.request('orders', 'read'),
    client.request('orders', 'read'),
  ]
  const successful = Promise.all(waiting)
  void successful.catch(() => {})
  const cancelled = assert.rejects(
    client.request('orders', 'read', undefined, { signal: abort.signal }),
    { code: 'CANCELLED' },
  )
  const timedOut = assert.rejects(
    client.stream('orders', 'read', undefined, { firstResponseTimeoutMs: 20 }).next(),
    { code: 'DEADLINE_EXCEEDED', cause: { phase: 'first-response' } },
  )
  try {
    await yieldToIo()
    assert.deepEqual(received.mock.calls.map(call => call.arguments), [['orders'], ['billing'], ['orders']])
    abort.abort()
    await cancelled
    await timedOut
    assert.equal(refreshSignal?.aborted, false)
  } finally {
    abort.abort()
    releaseRefresh()
    await Promise.allSettled([successful, cancelled, timedOut])
  }
  assert.deepEqual((await successful).map(String), ['new', 'new'])
  assert.equal(String(await client.request('billing', 'read')), 'old')
  assert.equal(original.onPeer.mock.callCount(), 1)
  assert.equal(replacement.onPeer.mock.callCount(), 1)
})

test('a successful refresh for the same address keeps its open business connection', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { registry, startService } = await connectRegistry(t)
  const service = await startService(['orders'], 'existing')
  const pick = t.mock.method(registry.discovery, 'pick')
  const client = createMicroClient({ discovery: registry.discovery })
  t.after(() => client.close())

  assert.equal(String(await client.request('orders', 'read')), 'existing')
  now = 30_001
  assert.equal(String(await client.request('orders', 'read')), 'existing')
  assert.equal(pick.mock.callCount(), 2)
  assert.equal(service.onPeer.mock.callCount(), 1)
})

test('starts route freshness after a picked address finishes dialing within the caller deadline', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { registry, startService } = await connectRegistry(t)
  const first = await startService(['orders'], 'first')
  const second = await startService(['orders'], 'second')
  const pick = t.mock.method(registry.discovery, 'pick')
  const open = RpcPeer.connect
  t.mock.method(RpcPeer, 'connect', async (
    /** @type {import('@ainess/rpc').RpcAddress} */ address,
    /** @type {import('@ainess/rpc').RpcPeerOptions | undefined} */ options,
  ) => {
    const peer = await open(address, options)
    if (address.port === first.server.address.port || address.port === second.server.address.port) now += 100
    return peer
  })
  const client = createMicroClient({ discovery: registry.discovery, routeTtlMs: 50, resolveTimeoutMs: 500 })
  t.after(() => client.close())

  assert.equal(String(await client.request('orders', 'read', undefined, { timeoutMs: 150 })), 'first')
  assert.equal(pick.mock.callCount(), 1)
  assert.equal(first.onPeer.mock.callCount(), 1)
  assert.equal(second.onPeer.mock.callCount(), 0)
  now += 49
  assert.equal(String(await client.request('orders', 'read')), 'first')
  assert.equal(pick.mock.callCount(), 1)
  now += 1
  assert.equal(String(await client.request('orders', 'read')), 'second')
  assert.equal(pick.mock.callCount(), 2)
})

test('reuses a warm route during a Registry outage only within the original stale allowance', {
  timeout: 5000,
}, async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { registry, registryServer, startService } = await connectRegistry(t)
  await startService(['orders'], 'existing')
  const pick = t.mock.method(registry.discovery, 'pick')
  const client = createMicroClient({ discovery: registry.discovery })
  const strict = createMicroClient({ discovery: registry.discovery, staleRouteMs: 0 })
  t.after(() => client.close())
  t.after(() => strict.close())
  assert.equal(String(await client.request('orders', 'read')), 'existing')
  assert.equal(String(await strict.request('orders', 'read')), 'existing')

  await registryServer.close()
  while (registry.state !== 'reconnecting') await yieldToIo(undefined, { signal: t.signal })
  now = 30_001
  assert.equal(String(await client.request('orders', 'read')), 'existing')
  await assert.rejects(strict.request('orders', 'read'), { code: 'UNAVAILABLE' })
  assert.equal(pick.mock.callCount(), 4)
  now = 50_000
  assert.equal(String(await client.request('orders', 'read')), 'existing')
  assert.equal(pick.mock.callCount(), 5)
  now = 60_001
  await assert.rejects(client.request('orders', 'read'), { code: 'UNAVAILABLE' })
})

test('reuses an expired warm route within its allowance during Registry call ID rotation', {
  timeout: 5_000,
}, async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { registry, startService } = await connectRegistry(t)
  const service = await startService(['orders'], 'existing')
  const client = createMicroClient({ discovery: registry.discovery })
  const strict = createMicroClient({ discovery: registry.discovery, staleRouteMs: 0 })
  t.after(async () => { await Promise.all([client.close(), strict.close()]) })
  assert.equal(String(await client.request('orders', 'read')), 'existing')
  assert.equal(String(await strict.request('orders', 'read')), 'existing')

  const events = new EventEmitter()
  let resume = () => {}
  const releasing = new Promise(resolve => { resume = () => resolve(undefined) })
  const request = RpcPeer.prototype.request
  /** @this {RpcPeer} */
  async function observePick(
    /** @type {string} */ name,
    /** @type {Uint8Array | undefined} */ data,
    /** @type {import('@ainess/rpc').RpcCallOptions | undefined} */ options,
  ) {
    const result = await request.call(this, name, data, options)
    if (name === registryMethods.pick && data && JSON.parse(Buffer.from(data).toString()).service === 'held') {
      events.emit('holding')
      await releasing
    }
    return result
  }
  t.mock.method(RpcPeer.prototype, 'request', observePick)
  const holding = once(events, 'holding', { signal: t.signal })
  const held = registry.discovery.pick({ service: 'held' })
  try {
    await Promise.race([holding, held])
    const nextCallId = Object.getOwnPropertyDescriptor(MessageModem.prototype, 'nextCallId')?.get
    assert.ok(nextCallId)
    const exhaust = t.mock.getter(MessageModem.prototype, 'nextCallId', /** @this {MessageModem} */ function () {
      const next = nextCallId.call(this)
      return next === 9 ? MAX_CALL_ID : next
    })
    try {
      assert.deepEqual(await registry.discovery.pick({ service: 'orders' }), service.server.address)
    } finally {
      exhaust.mock.restore()
    }

    now = 30_001
    assert.equal(String(await client.request('orders', 'read')), 'existing')
    await assert.rejects(strict.request('orders', 'read'), { code: 'RESOURCE_EXHAUSTED' })
    now = 60_001
    await assert.rejects(client.request('orders', 'read'), { code: 'RESOURCE_EXHAUSTED' })
  } finally {
    resume()
    assert.equal(await held, null)
    while (registry.state !== 'ready') await delay(10, undefined, { signal: t.signal })
  }
  now += 1_000
  assert.equal(String(await client.request('orders', 'read')), 'existing')
  assert.equal(service.onPeer.mock.callCount(), 2)
})

test('does not use a stale route when a remote Registry reports resource exhaustion', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { startService } = await connectRegistry(t)
  const service = await startService(['orders'], 'existing')
  let rejectPick = false
  const registryServer = await RpcServer.listen({ host, port: 0, methods: [{
    name: registryMethods.pick,
    mode: RpcMode.Unary,
    handle() {
      if (rejectPick) throw new RpcError('RESOURCE_EXHAUSTED', 'Registry lookup capacity reached')
      return encodeRegistryMessage(service.server.address)
    },
  }] })
  const registry = await RegistryClient.connect(registryServer.address)
  const client = createMicroClient({ discovery: registry.discovery })
  t.after(async () => {
    await client.close()
    await registry.close()
    await registryServer.close()
  })
  assert.equal(String(await client.request('orders', 'read')), 'existing')
  rejectPick = true
  now = 30_001
  await assert.rejects(client.request('orders', 'read'), {
    code: 'RESOURCE_EXHAUSTED', message: 'Registry lookup capacity reached',
  })
  assert.equal(service.onPeer.mock.callCount(), 1)
})

test('an empty result from Registry rules out stale reuse even during a later outage', { timeout: 5000 }, async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { registry, registryServer, startService } = await connectRegistry(t)
  const source = await startService(['orders'], 'retired')
  const client = createMicroClient({ discovery: registry.discovery, routeTtlMs: 10, staleRouteMs: 1_000 })
  t.after(() => client.close())
  assert.equal(String(await client.request('orders', 'read')), 'retired')

  await registry.discovery.unregister({ ...source.server.address, services: ['orders'] })
  now = 11
  await assert.rejects(client.request('orders', 'read'), { code: 'UNAVAILABLE' })
  await registryServer.close()
  while (registry.state !== 'reconnecting') await yieldToIo(undefined, { signal: t.signal })
  now = 500
  await assert.rejects(client.request('orders', 'read'), { code: 'UNAVAILABLE' })
})

for (const outcome of ['fresh', 'eligible stale', 'no']) {
  test(`uses ${outcome} connection when alternate discovery cannot select an address`, {
    timeout: 5000,
  }, async (t) => {
    let now = 0
    t.mock.method(performance, 'now', () => now)
    const { registry, registryServer, startService } = await connectRegistry(t)
    const old = await startService(['orders'], 'old')
    let resume = () => {}
    const alternativeFailed = new Promise(resolve => { resume = () => resolve(undefined) })
    t.after(() => resume())
    const picked = t.mock.fn()
    const client = createMicroClient({
      discovery: {
        async pick(query, options) {
          try {
            const address = await registry.discovery.pick(query, options)
            picked(address?.port)
            if (!address) resume()
            return address
          } catch (error) {
            if (error instanceof RpcError && error.code === 'UNAVAILABLE') resume()
            picked(error)
            throw error
          }
        },
      },
      resolveTimeoutMs: 500, connectTimeoutMs: 600,
    })
    t.after(() => client.close())
    assert.equal(String(await client.request('orders', 'read')), 'old')
    await registry.discovery.unregister({ ...old.server.address, services: ['orders'] })
    const replacement = await startService(['orders'], 'new')
    const open = RpcPeer.connect
    t.mock.method(RpcPeer, 'connect', async (
      /** @type {import('@ainess/rpc').RpcAddress} */ address,
      /** @type {import('@ainess/rpc').RpcPeerOptions | undefined} */ options,
    ) => {
      if (address.port === replacement.server.address.port) {
        if (outcome === 'no') await registry.discovery.unregister({ ...address, services: ['orders'] })
        else await registryServer.close()
        await alternativeFailed
        if (outcome !== 'fresh') throw new RpcError('UNAVAILABLE', 'Fresh connection failed')
      }
      return open(address, options)
    })

    now = 30_001
    const reading = client.request('orders', 'read')
    if (outcome === 'no') {
      await assert.rejects(reading, { code: 'UNAVAILABLE' })
    } else {
      assert.equal(String(await reading), outcome === 'fresh' ? 'new' : 'old')
    }
    assert.equal(picked.mock.callCount(), 3)
    assert.equal(old.onPeer.mock.callCount(), 1)
    assert.equal(replacement.onPeer.mock.callCount(), outcome === 'fresh' ? 1 : 0)
  })
}
