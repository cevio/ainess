import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { micro, microListener } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { RpcError, RpcPeer, RpcServer } from '@ainess/rpc'
import { defineApp, use } from '../dist/index.js'

const registryAddress = { host: '127.0.0.1', port: 9900 }
const microPlugin = use(micro, {
  registry: { ...registryAddress, listen: true },
  services: ['demo'],
  controllers: { directory: new URL('./fixtures/rpc/', import.meta.url), prefix: 'demo' },
})

test('registers after binding, discovers the service, and unregisters before closing', async (t) => {
  const microAddress = { host: '127.0.0.1', port: 33001 }
  const expectedRegistration = { ...microAddress, services: ['demo'] }
  const lifecycle = /** @type {string[]} */ ([])
  const events = new EventEmitter()
  const binding = once(events, 'binding')
  const bound = once(events, 'bound')
  /** @type {import('@ainess/registry-client').RegistrationRequest | undefined} */
  let registration

  /** @type {Pick<import('@ainess/registry-client').RegistryDiscovery, 'register' | 'unregister' | 'pick'>} */
  const discovery = {
    async register(request) {
      assert.deepEqual(request, expectedRegistration)
      lifecycle.push('registered')
      registration = request
      return { registered: [...request.services] }
    },
    async unregister(request) {
      assert.deepEqual(request, registration)
      lifecycle.push('unregistered')
      registration = undefined
    },
    async pick({ service }) {
      lifecycle.push('discovered')
      if (!registration?.services.includes(service)) return null
      return { host: registration.host, port: registration.port }
    },
  }
  t.mock.method(RegistryServer, 'listen', async (/** @type {import('@ainess/rpc').RpcAddress} */ address) => {
    assert.deepEqual(address, registryAddress)
    lifecycle.push('registry listening')
    return { address, async close() { lifecycle.push('registry closed') } }
  })
  t.mock.method(RegistryClient, 'connect', async (/** @type {import('@ainess/rpc').RpcAddress} */ address) => {
    assert.deepEqual(address, registryAddress)
    lifecycle.push('registry connected')
    return { discovery, async close() { lifecycle.push('registry disconnected') } }
  })
  t.mock.method(RpcServer, 'listen', async (/** @type {import('@ainess/rpc').RpcServerOptions} */ options) => {
    assert.deepEqual({ host: options.host, port: options.port }, { host: '127.0.0.1', port: 3001 })
    assert.deepEqual(options.methods?.map(({ name }) => name), ['demo.echo'])
    events.emit('binding')
    await bound
    lifecycle.push('micro listening')
    return { address: microAddress, async close() { lifecycle.push('micro closed') } }
  })
  t.mock.method(RpcPeer, 'connect', async (/** @type {import('@ainess/rpc').RpcAddress} */ address) => {
    assert.deepEqual(address, microAddress)
    lifecycle.push('micro connected')
    return {
      remainingOutgoingCallIds: 10,
      onClose() { return () => {} },
      async request(/** @type {string} */ method, /** @type {Uint8Array} */ data) {
        assert.equal(method, 'demo.echo')
        return data
      },
      async close() {},
    }
  })

  const starting = defineApp({
    plugins: { micro: microPlugin },
    entries: { micro: use(microListener, { host: '127.0.0.1', port: 3001 }) },
  }).start()
  t.after(async () => {
    events.emit('bound')
    await starting.then((running) => running.stop(), () => {})
  })

  await Promise.race([binding, starting])
  assert.deepEqual(lifecycle, ['registry listening', 'registry connected'])
  events.emit('bound')
  const running = await starting
  assert.deepEqual(registration, expectedRegistration)

  const data = new TextEncoder().encode('hello')
  assert.deepEqual(await running.ctx.micro.request('demo', 'demo.echo', data), data)
  await running.stop()
  assert.equal(registration, undefined)
  assert.deepEqual(lifecycle, [
    'registry listening', 'registry connected', 'micro listening', 'registered', 'discovered', 'micro connected',
    'unregistered', 'micro closed', 'registry disconnected', 'registry closed',
  ])
})

test('uses an external Registry address without opening a local Registry listener', async (t) => {
  const address = { host: 'registry.example', port: 9900 }
  const close = t.mock.fn(async () => {})
  t.mock.method(RegistryServer, 'listen', () => assert.fail('Started a local Registry'))
  t.mock.method(RegistryClient, 'connect', async (/** @type {import('@ainess/registry-client').RpcAddress} */ target) => {
    assert.deepEqual(target, address)
    return { discovery: { async pick() { return null } }, close }
  })

  const app = await defineApp({ plugins: { micro: use(micro, { registry: address }) } }).start()
  t.after(() => app.stop())
  await assert.rejects(app.ctx.micro.request('missing', 'missing.echo'), { code: 'UNAVAILABLE' })
  await app.stop()
  assert.equal(close.mock.callCount(), 1)
})

test('cancels a pending local Registry connection and closes its server', { timeout: 5_000 }, async (t) => {
  const events = new EventEmitter()
  const connecting = once(events, 'connecting')
  const released = once(events, 'release')
  const actualAddress = { host: '127.0.0.1', port: 19900 }
  const close = t.mock.fn(async () => {})
  t.mock.method(RegistryServer, 'listen', async () => ({ address: actualAddress, close }))
  t.mock.method(RegistryClient, 'connect', async (
    /** @type {import('@ainess/registry-client').RpcAddress} */ address,
    /** @type {import('@ainess/registry-client').RegistryClientOptions} */ options,
  ) => {
    assert.deepEqual(address, actualAddress)
    const { signal } = options
    assert.ok(signal)
    events.emit('connecting', signal)
    await Promise.race([once(signal, 'abort'), released])
    throw new RpcError('CANCELLED', 'Registry connection cancelled')
  })

  const controller = new AbortController()
  const app = defineApp({ plugins: { micro: microPlugin } })
  const starting = app.start({ signal: controller.signal })
  t.after(async () => {
    events.emit('release')
    await starting.then((running) => running.stop(), () => {})
  })

  const result = await Promise.race([connecting, starting])
  assert.ok(Array.isArray(result))
  const [signal] = result
  const cancelled = assert.rejects(starting, (reason) => reason === controller.signal.reason)
  controller.abort()
  await cancelled
  assert.equal(signal.aborted, true)
  assert.equal(close.mock.callCount(), 1)
})
