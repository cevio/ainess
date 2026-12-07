import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { microListener, microWithRegistry } from '@ainess/micro'
import { microControllers } from '@ainess/micro/controllers'
import { RegistryClient, registry } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { registryMethods } from '@ainess/registry-shared'
import { RpcCallIdsExhaustedError, RpcError, RpcMode, RpcPeer, RpcServer } from '@ainess/rpc'
import { Context } from '@deepseek-ai/cordis'
import { MessageModem } from '../../rpc/dist/modem.js'
import { MAX_CALL_ID } from '../../rpc/dist/wire.js'

/** @typedef {import('@ainess/registry-client').RegistrationRequest} RegistrationRequest */

test('uses a Registry installed later and leaves it running when Micro stops', { timeout: 5_000 }, async (t) => {
  const host = '127.0.0.1'
  const server = await RegistryServer.listen({ host, port: 0 })
  const app = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-registry-'))
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
    await rm(directory, { recursive: true, force: true })
  })
  await writeFile(join(directory, 'echo.rpc.mjs'), 'export default () => ({ mode: 0, handle: ({ data }) => data })')

  const micro = app.plugin(microWithRegistry({ services: ['echo'], controllers: { directory } }))
  assert.equal(app.get('micro'), undefined)
  const control = app.plugin(registry, { address: server.address })
  await control.await()
  const existing = app.registryClient
  await micro.await()
  assert.equal(app.registryClient, existing)

  const listener = app.plugin(microListener, { host, port: 0 })
  await listener.await()
  const client = app.micro
  const bytes = new TextEncoder().encode('through shared Registry')
  assert.deepEqual(new Uint8Array(await client.request('echo', 'echo', bytes)), bytes)

  await listener.dispose()
  await micro.dispose()
  assert.equal(app.get('micro'), undefined)
  assert.equal(app.get('microServices'), undefined)
  assert.equal(app.registryClient, existing)
  assert.deepEqual(await existing.discovery.list({ service: 'echo' }), [])
  await assert.rejects(client.request('echo', 'echo', bytes), { code: 'UNAVAILABLE', message: 'Micro client is closed' })
})

test('the native Micro listener only takes its binding from the injected Registry and Controller', {
  timeout: 5_000,
}, async t => {
  const host = '127.0.0.1'
  const server = await RegistryServer.listen({ host, port: 0 })
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
  })
  await app.plugin(registry, { address: server.address }).await()
  /** @type {import('@ainess/rpc').RpcMethod} */
  const method = { name: 'native', mode: RpcMode.Unary, handle: ({ data }) => data }
  await app.plugin(ctx => {
    ctx.provide('microConfigRuntime', { description: 'application-owned metadata' })
    ctx.provide('microControllers', [method])
  }).await()
  await app.plugin(microListener, { host, port: 0, services: ['native'] }).await()

  const [address] = await app.registryClient.discovery.list({ service: 'native' })
  assert.ok(address)
  const peer = await RpcPeer.connect(address)
  t.after(() => peer.close())
  assert.equal(new TextDecoder().decode(await peer.request('native', new TextEncoder().encode('normal'))), 'normal')
})

for (const services of [undefined, ['fallback']]) {
  test(`follows the Micro services provider ${services ? 'with' : 'without'} a listener fallback`, {
    timeout: 5_000,
  }, async (t) => {
    const host = '127.0.0.1'
    const server = await RegistryServer.listen({ host, port: 0 })
    const app = new Context()
    const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-services-'))
    t.after(async () => {
      await app.fiber.dispose()
      await server.close()
      await rm(directory, { recursive: true, force: true })
    })

    await writeFile(join(directory, 'echo.rpc.mjs'), 'export default () => ({ mode: 0, handle: ({ data }) => data })')
    await app.plugin(registry, { address: server.address }).await()
    await app.plugin(microControllers({ directory })).await()
    const first = app.plugin(microWithRegistry({ services: ['first'] }))
    await first.await()
    const listener = app.plugin(microListener, { host, services })
    await listener.await()
    const { discovery } = app.registryClient
    const [address] = await discovery.list({ service: 'first' })
    assert.ok(address)
    const peer = await RpcPeer.connect(address)
    t.after(() => peer.close())
    assert.deepEqual(await discovery.list({ service: 'fallback' }), [])

    await first.dispose()
    const signal = AbortSignal.timeout(1_500)
    while ((await discovery.list({ service: 'first' })).length) await delay(10, undefined, { signal })
    if (services) {
      let fallback = await discovery.list({ service: 'fallback' })
      while (!fallback.length) {
        await delay(10, undefined, { signal })
        fallback = await discovery.list({ service: 'fallback' })
      }
      assert.deepEqual(fallback, [address])
    }

    await app.plugin(microWithRegistry({ services: ['second'] })).await()
    let second = await discovery.list({ service: 'second' })
    while (!second.length) {
      await delay(10, undefined, { signal })
      second = await discovery.list({ service: 'second' })
    }
    assert.deepEqual(second, [address])
    const bytes = new TextEncoder().encode('same connection')
    assert.deepEqual(new Uint8Array(await peer.request('echo', bytes)), bytes)
    assert.deepEqual(await discovery.list({ service: 'first' }), [])
    assert.deepEqual(await discovery.list({ service: 'fallback' }), [])
    await listener.dispose()
    assert.deepEqual(await discovery.list({ service: 'second' }), [])
  })
}

test('registers the latest service IDs after the Registry control connection recovers', {
  timeout: 7_000,
}, async (t) => {
  const host = '127.0.0.1'
  let server = await RegistryServer.listen({ host, port: 0 })
  const registryAddress = server.address
  const app = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-services-reconnect-'))
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
    await rm(directory, { recursive: true, force: true })
  })
  await app.plugin(registry, { address: registryAddress }).await()
  await app.plugin(microControllers({ directory })).await()
  const first = app.plugin(microWithRegistry({ services: ['first'] }))
  await first.await()
  await app.plugin(microListener, { host }).await()
  const control = app.registryClient
  const [endpoint] = await control.discovery.list({ service: 'first' })
  assert.ok(endpoint)

  const signal = AbortSignal.timeout(4_000)
  const readState = () => control.state
  await server.close()
  while (readState() !== 'reconnecting') await delay(10, undefined, { signal })
  await first.dispose()
  await app.plugin(microWithRegistry({ services: ['second'] })).await()
  assert.equal(readState(), 'reconnecting')

  server = await RegistryServer.listen(registryAddress)
  while (readState() !== 'ready') await delay(10, undefined, { signal })
  let second = await control.discovery.list({ service: 'second' })
  while (!second.length) {
    await delay(10, undefined, { signal })
    second = await control.discovery.list({ service: 'second' })
  }
  assert.deepEqual(second, [endpoint])
  assert.deepEqual(await control.discovery.list({ service: 'first' }), [])
})

test('retains common service IDs and skips a superseded registration', { timeout: 5_000 }, async (t) => {
  const host = '127.0.0.1'
  const server = await RegistryServer.listen({ host, port: 0 })
  const reader = await RegistryClient.connect(server.address)
  const app = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-registration-delta-'))
  const events = new EventEmitter()
  let resume = () => {}
  const releasing = new Promise(resolve => { resume = () => resolve(undefined) })
  t.after(async () => {
    resume()
    await app.fiber.dispose()
    await reader.close()
    await server.close()
    await rm(directory, { recursive: true, force: true })
  })

  await app.plugin(registry, { address: server.address }).await()
  await app.plugin(microControllers({ directory })).await()
  const first = app.plugin(microWithRegistry({ services: ['common', 'initial'] }))
  await first.await()
  const listener = app.plugin(microListener, { host, services: ['common', 'fallback'] })
  await listener.await()
  const discovery = app.registryClient.discovery
  const list = (/** @type {string} */ service) => reader.discovery.list({ service })
  const [endpoint] = await list('common')
  assert.ok(endpoint)

  const { register, unregister } = discovery
  const registrations = t.mock.method(discovery, 'register', register)
  t.mock.method(discovery, 'unregister', async (/** @type {RegistrationRequest} */ request) => {
    await unregister(request)
    if (!request.services.includes('initial')) return
    events.emit('withdrawn')
    await releasing
  })
  const signal = AbortSignal.timeout(2_000)
  const withdrawn = once(events, 'withdrawn', { signal })
  await first.dispose()
  await withdrawn
  const retained = await list('common')
  await app.plugin(microWithRegistry({ services: ['common', 'latest'] })).await()
  resume()

  let latest = await list('latest')
  while (!latest.length) {
    await delay(10, undefined, { signal })
    latest = await list('latest')
  }
  assert.deepEqual({
    retained,
    latest,
    writes: registrations.mock.calls.map(({ arguments: [request] }) => request.services),
  }, { retained: [endpoint], latest: [endpoint], writes: [['latest']] })
  assert.deepEqual(await list('fallback'), [])
  await listener.dispose()
  assert.deepEqual(await list('common'), [])
  assert.deepEqual(await list('latest'), [])
})

test('keeps confirmed registrations when a replacement service list is invalid', { timeout: 5_000 }, async t => {
  const host = '127.0.0.1'
  const server = await RegistryServer.listen({ host, port: 0 })
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
  })

  await app.plugin(registry, { address: server.address }).await()
  app.provide('microControllers', [])
  const initial = app.plugin(microWithRegistry({ services: ['common', 'initial'] }))
  await initial.await()
  await app.plugin(microListener, { host, services: ['common', 'next', ' '] }).await()
  const { discovery } = app.registryClient
  const [endpoint] = await discovery.list({ service: 'initial' })
  assert.ok(endpoint)

  const events = new EventEmitter()
  t.mock.method(app.logger, 'error', (/** @type {unknown} */ error) => { events.emit('rejected', error) })
  const signal = AbortSignal.timeout(2_000)
  const rejected = once(events, 'rejected', { signal })
  await initial.dispose()
  const [error] = await rejected
  assert.ok(error instanceof TypeError)
  assert.deepEqual(await discovery.list({ service: 'initial' }), [endpoint])
  assert.deepEqual(await discovery.list({ service: 'common' }), [endpoint])
  assert.deepEqual(await discovery.list({ service: 'next' }), [])

  await app.plugin(microWithRegistry({ services: ['common', 'next'] })).await()
  let next = await discovery.list({ service: 'next' })
  while (!next.length) {
    await delay(10, undefined, { signal })
    next = await discovery.list({ service: 'next' })
  }
  assert.deepEqual(next, [endpoint])
  assert.deepEqual(await discovery.list({ service: 'initial' }), [])
})

test('encodes a prepared replacement once across Micro and Registry', { timeout: 5_000 }, async t => {
  const host = '127.0.0.1'
  const server = await RegistryServer.listen({ host, port: 0 })
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
  })
  await app.plugin(registry, { address: server.address }).await()
  app.provide('microControllers', [])
  const initial = app.plugin(microWithRegistry({ services: ['old'] }))
  await initial.await()
  await app.plugin(microListener, { host, services: ['new'] }).await()
  const stringify = t.mock.method(JSON, 'stringify')
  await initial.dispose()

  const signal = AbortSignal.timeout(2_000)
  const discovery = app.registryClient.discovery
  while (!(await discovery.list({ service: 'new' })).length) await delay(10, undefined, { signal })
  const registrations = stringify.mock.calls.filter(({ arguments: [value] }) =>
    value?.host === host && value.services?.length === 1 && value.services[0] === 'new')
  assert.equal(registrations.length, 1)
  assert.deepEqual(await discovery.list({ service: 'old' }), [])
})

test('applies the current service IDs when a superseded change fails', { timeout: 5_000 }, async (t) => {
  const host = '127.0.0.1'
  const server = await RegistryServer.listen({ host, port: 0 })
  const app = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-superseded-registration-'))
  const events = new EventEmitter()
  let resume = () => {}
  const releasing = new Promise(resolve => { resume = () => resolve(undefined) })
  t.after(async () => {
    resume()
    await app.fiber.dispose()
    await server.close()
    await rm(directory, { recursive: true, force: true })
  })

  await app.plugin(registry, { address: server.address }).await()
  await app.plugin(microControllers({ directory })).await()
  const first = app.plugin(microWithRegistry({ services: ['common', 'initial'] }))
  await first.await()
  await app.plugin(microListener, { host, services: ['common', 'superseded'] }).await()
  const discovery = app.registryClient.discovery
  const [endpoint] = await discovery.list({ service: 'common' })
  assert.ok(endpoint)
  const { register } = discovery
  t.mock.method(discovery, 'register', async (/** @type {RegistrationRequest} */ request) => {
    if (request.services.includes('superseded')) {
      events.emit('registering')
      await releasing
      throw new TypeError('Registry rejected the registration')
    }
    return register(request)
  })

  const signal = AbortSignal.timeout(2_000)
  const registering = once(events, 'registering', { signal })
  await first.dispose()
  await registering
  await app.plugin(microWithRegistry({ services: ['common', 'latest'] })).await()
  resume()

  let latest = await discovery.list({ service: 'latest' })
  while (!latest.length) {
    await delay(10, undefined, { signal })
    latest = await discovery.list({ service: 'latest' })
  }
  assert.deepEqual(latest, [endpoint])
  assert.deepEqual(await discovery.list({ service: 'common' }), [endpoint])
})

test('a replacement service configuration interrupts a pending Registry backoff', { timeout: 5_000 }, async t => {
  const host = '127.0.0.1'
  const server = await RegistryServer.listen({ host, port: 0 })
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
  })
  await app.plugin(registry, { address: server.address }).await()
  app.provide('microControllers', [])
  const initial = await app.plugin(microWithRegistry({ services: ['common'] })).await()
  await app.plugin(microListener, { host, services: ['common', 'temporary'] }).await()

  const discovery = app.registryClient.discovery
  const events = new EventEmitter()
  const { register } = discovery
  let attempts = 0
  t.mock.method(discovery, 'register', async (/** @type {RegistrationRequest} */ request) => {
    const services = request.services
    if (services.includes('temporary')) {
      if (++attempts === 5) events.emit('temporary')
      throw new RpcError('UNAVAILABLE', 'Registry temporarily unavailable')
    }
    const result = await register(request)
    if (services.includes('latest')) events.emit('latest')
    return result
  })
  t.mock.method(Math, 'random', () => 0.99)
  const temporary = once(events, 'temporary', { signal: AbortSignal.timeout(3_000) })
  await initial.dispose()
  await temporary
  await setImmediate()
  const replacement = once(events, 'latest', { signal: AbortSignal.timeout(600) })
  await app.plugin(microWithRegistry({ services: ['common', 'latest'] })).await()
  await replacement
})

for (const operation of /** @type {const} */ (['register', 'unregister'])) {
  test(`skips a superseded ${operation} still queued in Registry Client`, { timeout: 5_000 }, async (t) => {
    const host = '127.0.0.1'
    const server = await RegistryServer.listen({ host, port: 0 })
    const reader = await RegistryClient.connect(server.address)
    const app = new Context()
    const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-registry-queue-'))
    const events = new EventEmitter()
    let resume = () => {}
    const releasing = new Promise(resolve => { resume = () => resolve(undefined) })
    t.after(async () => {
      resume()
      await app.fiber.dispose()
      await reader.close()
      await server.close()
      await rm(directory, { recursive: true, force: true })
    })

    await app.plugin(registry, { address: server.address }).await()
    await app.plugin(microControllers({ directory })).await()
    const first = app.plugin(microWithRegistry({ services: ['common', 'keep'] }))
    await first.await()
    const adding = operation === 'register'
    const services = adding ? ['common', 'keep', 'fallback'] : ['common']
    await app.plugin(microListener, { host, services }).await()
    const discovery = app.registryClient.discovery
    const [endpoint] = await reader.discovery.list({ service: 'keep' })
    assert.ok(endpoint)

    const stale = adding ? 'fallback' : 'keep'
    const staleRequests = t.mock.fn()
    const request = RpcPeer.prototype.request
    /** @this {RpcPeer} */
    async function observeRequest(
      /** @type {string} */ name,
      /** @type {Uint8Array | undefined} */ data,
      /** @type {import('@ainess/rpc').RpcCallOptions | undefined} */ options,
    ) {
      const result = await request.call(this, name, data, options)
      const ids = data && JSON.parse(Buffer.from(data).toString()).services
      if (name.endsWith('.register') && ids?.includes('unrelated')) {
        events.emit('blocking')
        await releasing
      }
      if (name.endsWith('.' + operation) && ids?.includes(stale)) staleRequests()
      return result
    }
    t.mock.method(RpcPeer.prototype, 'request', observeRequest)
    const write = adding ? discovery.register : discovery.unregister
    t.mock.method(discovery, operation, (
      /** @type {RegistrationRequest} */ claim,
      /** @type {import('@ainess/registry-client').RegistryWriteOptions | undefined} */ options,
    ) => {
      const pending = write(claim, options)
      if (claim.services.includes(stale)) events.emit('queued')
      return pending
    })

    const signal = AbortSignal.timeout(2_000)
    const blocking = once(events, 'blocking', { signal })
    const held = discovery.register({ ...server.address, services: ['unrelated'] })
    await blocking
    const queued = once(events, 'queued', { signal })
    await first.dispose()
    await queued
    await app.plugin(microWithRegistry({ services: ['common', 'keep', 'latest'] })).await()
    resume()
    await held

    let latest = await reader.discovery.list({ service: 'latest' })
    while (!latest.length) {
      await delay(10, undefined, { signal })
      latest = await reader.discovery.list({ service: 'latest' })
    }
    assert.deepEqual(latest, [endpoint])
    assert.deepEqual(await reader.discovery.list({ service: 'keep' }), [endpoint])
    assert.deepEqual(await reader.discovery.list({ service: 'fallback' }), [])
    assert.equal(staleRequests.mock.callCount(), 0)
  })
}

test('publishes a reselected service after losing its withdrawal confirmation', { timeout: 5_000 }, async (t) => {
  const host = '127.0.0.1'
  const server = await RegistryServer.listen({ host, port: 0 })
  const reader = await RegistryClient.connect(server.address)
  const app = new Context()
  const events = new EventEmitter()
  let resume = () => {}
  const releasing = new Promise(resolve => { resume = () => resolve(undefined) })
  t.after(async () => {
    resume()
    await app.fiber.dispose()
    await reader.close()
    await server.close()
  })

  await app.plugin(registry, { address: server.address }).await()
  app.provide('microControllers', [])
  const initial = app.plugin(microWithRegistry({ services: ['common', 'old'] }))
  await initial.await()
  await app.plugin(microListener, { host, services: ['common', 'middle'] }).await()
  const discovery = reader.discovery
  const [endpoint] = await discovery.list({ service: 'old' })
  assert.ok(endpoint)

  let loseConfirmation = true
  const request = RpcPeer.prototype.request
  /** @this {RpcPeer} */
  async function interceptWithdrawal(
    /** @type {string} */ name,
    /** @type {Uint8Array | undefined} */ data,
    /** @type {import('@ainess/rpc').RpcCallOptions | undefined} */ options,
  ) {
    const result = await request.call(this, name, data, options)
    if (name === registryMethods.unregister && loseConfirmation) {
      loseConfirmation = false
      events.emit('withdrawn')
      await releasing
      throw new RpcError('UNAVAILABLE', 'lost withdrawal confirmation')
    }
    return result
  }
  t.mock.method(RpcPeer.prototype, 'request', interceptWithdrawal)

  const signal = AbortSignal.timeout(2_000)
  const withdrawn = once(events, 'withdrawn', { signal })
  await initial.dispose()
  await withdrawn
  assert.deepEqual(await discovery.list({ service: 'old' }), [])
  await app.plugin(microWithRegistry({ services: ['common', 'old', 'new'] })).await()
  resume()

  while (!(await discovery.list({ service: 'new' })).length) {
    await delay(10, undefined, { signal })
  }
  assert.deepEqual(await discovery.list({ service: 'old' }), [endpoint])
  assert.deepEqual(await discovery.list({ service: 'new' }), [endpoint])
  assert.deepEqual(await discovery.list({ service: 'common' }), [endpoint])
  assert.deepEqual(await discovery.list({ service: 'middle' }), [])
})

for (const operation of /** @type {const} */ (['register', 'unregister'])) {
  test(`retries ${operation} interrupted by Registry call ID rotation`, { timeout: 5_000 }, async (t) => {
    const host = '127.0.0.1'
    const server = await RegistryServer.listen({ host, port: 0 })
    const reader = await RegistryClient.connect(server.address)
    const app = new Context()
    const events = new EventEmitter()
    let resume = () => {}
    const releasing = new Promise(resolve => { resume = () => resolve(undefined) })
    t.after(async () => {
      resume()
      await app.fiber.dispose()
      await reader.close()
      await server.close()
    })

    await app.plugin(registry, { address: server.address }).await()
    app.provide('microControllers', [])
    const services = operation === 'register' ? ['common'] : ['common', 'old']
    const initial = app.plugin(microWithRegistry({ services }))
    await initial.await()
    await app.plugin(microListener, { host, services: ['common', 'new'] }).await()
    const [endpoint] = await reader.discovery.list({ service: 'common' })
    assert.ok(endpoint)

    const request = RpcPeer.prototype.request
    /** @this {RpcPeer} */
    async function observeControlCall(
      /** @type {string} */ name,
      /** @type {Uint8Array | undefined} */ data,
      /** @type {import('@ainess/rpc').RpcCallOptions | undefined} */ options,
    ) {
      try {
        const result = await request.call(this, name, data, options)
        if (name === registryMethods.pick && data && JSON.parse(Buffer.from(data).toString()).service === 'held') {
          events.emit('holding')
          await releasing
        }
        return result
      } catch (error) {
        if (name === registryMethods[operation]) events.emit('write-failed', error)
        throw error
      }
    }
    t.mock.method(RpcPeer.prototype, 'request', observeControlCall)

    const signal = AbortSignal.timeout(3_000)
    const holding = once(events, 'holding', { signal })
    const control = app.registryClient
    const held = control.discovery.pick({ service: 'held' })
    await holding
    const nextCallId = Object.getOwnPropertyDescriptor(MessageModem.prototype, 'nextCallId')?.get
    assert.ok(nextCallId)
    const exhaust = t.mock.getter(MessageModem.prototype, 'nextCallId', /** @this {MessageModem} */ function () {
      const next = nextCallId.call(this)
      return next === 5 ? MAX_CALL_ID : next
    })
    try {
      assert.deepEqual(await control.discovery.pick({ service: 'common' }), endpoint)
    } finally {
      exhaust.mock.restore()
    }

    const failed = once(events, 'write-failed', { signal })
    await initial.dispose()
    const [error] = await failed
    assert.ok(error instanceof RpcCallIdsExhaustedError)
    assert.equal(error.name, 'RpcError')
    assert.equal(error.code, 'RESOURCE_EXHAUSTED')
    assert.equal(error.message, 'RPC connection exhausted its call IDs')
    assert.deepEqual(await reader.discovery.list({ service: 'common' }), [endpoint])
    resume()
    assert.equal(await held, null)

    const deadline = performance.now() + 2_000
    let added = await reader.discovery.list({ service: 'new' })
    while (!added.length && performance.now() < deadline) {
      await delay(10, undefined, { signal })
      added = await reader.discovery.list({ service: 'new' })
    }
    assert.deepEqual(added, [endpoint])
    assert.deepEqual(await reader.discovery.list({ service: 'common' }), [endpoint])
    assert.deepEqual(await reader.discovery.list({ service: 'old' }), [])
  })
}

test('does not retry a remote resource rejection as local Registry call ID exhaustion', async (t) => {
  const host = '127.0.0.1'
  const events = new EventEmitter()
  const rejected = t.mock.fn()
  const server = await RpcServer.listen({ host, port: 0, methods: [
    {
      name: registryMethods.register,
      mode: RpcMode.Unary,
      handle({ data }) {
        const { services } = JSON.parse(Buffer.from(data).toString())
        if (services.includes('full')) {
          rejected()
          events.emit('rejected')
          throw new RpcError('RESOURCE_EXHAUSTED', 'Registry reached its configured registration limit')
        }
        return Buffer.from(JSON.stringify({ registered: services }))
      },
    },
    {
      name: registryMethods.unregister,
      mode: RpcMode.Unary,
      handle() { return Buffer.from('{"removed":[]}') },
    },
  ] })
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
  })
  await app.plugin(registry, { address: server.address }).await()
  app.provide('microControllers', [])
  const initial = app.plugin(microWithRegistry({ services: ['common'] }))
  await initial.await()
  await app.plugin(microListener, { host, services: ['common', 'full'] }).await()

  const result = once(events, 'rejected', { signal: AbortSignal.timeout(2_000) })
  await initial.dispose()
  await result
  await delay(250)
  assert.equal(rejected.mock.callCount(), 1)
  assert.equal(app.registryClient.state, 'ready')
})

test('a Registry rejection during Micro startup disposal remains visible', { timeout: 5_000 }, async t => {
  const host = '127.0.0.1'
  const events = new EventEmitter()
  const registering = once(events, 'registering', { signal: t.signal })
  const reply = once(events, 'reply', { signal: t.signal })
  const server = await RpcServer.listen({
    host, port: 0, methods: [{
      name: registryMethods.register,
      mode: RpcMode.Unary,
      async handle() {
        events.emit('registering')
        await reply
        throw new RpcError('CANCELLED', 'Registry rejected registration independently')
      },
    }],
  })
  const app = new Context()
  t.after(async () => {
    events.emit('reply')
    await app.fiber.dispose()
    await server.close()
  })
  await app.plugin(registry, { address: server.address }).await()
  app.provide('microControllers', [])
  const owner = await app.plugin({ inject: microListener.inject, apply() {} }).await()
  const failed = assert.rejects(microListener.apply(owner.ctx, { host, services: ['orders'] }), {
    code: 'CANCELLED', message: 'Registry rejected registration independently',
  })
  await registering
  const disposing = owner.dispose()
  events.emit('reply')
  await Promise.all([disposing, failed])
})
