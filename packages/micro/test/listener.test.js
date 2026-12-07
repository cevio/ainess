import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import { EventEmitter, once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { isIPv4 } from 'node:net'
import os from 'node:os'
import test from 'node:test'
import { listenMicro, micro, microListener } from '@ainess/micro'
import { RegistryClient, registry } from '@ainess/registry-client'
import { RpcError, RpcMode, RpcPeer, RpcServer } from '@ainess/rpc'
import { Context } from '@deepseek-ai/cordis'

/** @typedef {import('@ainess/rpc').RpcServerOptions} RpcServerOptions */

const address = { host: '127.0.0.1', port: 3001 }
const listenerOptions = { ...address, services: ['demo'] }
/** @type {readonly import('@ainess/rpc').RpcMethod[]} */
const methods = [{ name: 'demo.echo', mode: RpcMode.Unary, handle: ({ data }) => data }]

/**
 * @param {import('node:test').TestContext} t
 * @param {Context} app
 * @param {Partial<Pick<import('@ainess/registry-client').RegistryDiscovery, 'register' | 'unregister'>>} [overrides]
 * @param {string} [localAddress]
 */
async function provideRegistry(t, app, overrides = {}, localAddress) {
  /** @type {Pick<import('@ainess/registry-client').RegistryDiscovery, 'register' | 'unregister'>} */
  const discovery = {
    async register({ services }) { return { registered: [...services] } },
    async unregister() {},
    ...overrides,
  }
  t.mock.method(RegistryClient, 'connect', async () => ({ discovery, localAddress, async close() {} }))
  await app.plugin(registry, { address: { host: '127.0.0.1', port: 9900 } }).await()
}

const originalMicroHost = process.env.MICRO_HOST
test.beforeEach(() => {
  delete process.env.MICRO_HOST
})
test.after(() => {
  if (originalMicroHost === undefined) delete process.env.MICRO_HOST
  else process.env.MICRO_HOST = originalMicroHost
})

test('binds and releases a listener with a registration-only adapter', async (t) => {
  const lifecycle = /** @type {number[]} */ ([])
  const listener = await listenMicro({
    host: address.host, services: ['demo'], methods,
    registry: {
      localAddress: undefined,
      discovery: {
        async register({ port, services }) {
          lifecycle.push(port)
          return { registered: [...services] }
        },
        async unregister({ port }) {
          lifecycle.push(port)
        },
      },
    },
  })
  t.after(() => listener.close())
  const peer = await RpcPeer.connect(listener.address)
  try {
    const bytes = new TextEncoder().encode('registrar-only listener')
    assert.deepEqual(new Uint8Array(await peer.request('demo.echo', bytes)), bytes)
  } finally {
    await peer.close()
  }
  await listener.close()
  assert.deepEqual(lifecycle, [listener.address.port, listener.address.port])
  const rebound = await RpcServer.listen(listener.address)
  await rebound.close()
})

test('a pre-aborted native listener leaves lazy Registry discovery untouched', async () => {
  const reason = new Error('cancel before startup')
  await assert.rejects(listenMicro({
    ...listenerOptions,
    signal: AbortSignal.abort(reason),
    registry: {
      localAddress: undefined,
      get discovery() { return assert.fail('Registry was read after cancellation') },
    },
  }), { code: 'CANCELLED', cause: reason })
})

test('an explicit null host does not fall back to the listener environment', async t => {
  process.env.MICRO_HOST = '127.0.0.1'
  const register = t.mock.fn(async () => ({ registered: [] }))
  const listening = listenMicro({
    host: JSON.parse('null'),
    services: ['demo'],
    registry: { localAddress: undefined, discovery: { register, async unregister() {} } },
  })
  await assert.rejects(listening.then(listener => listener.close()), { code: 'INVALID_ARGUMENT' })
  assert.equal(register.mock.callCount(), 0)
})

test('shares the close task when a registrar synchronously reenters it', { timeout: 2000 }, async (t) => {
  const events = new EventEmitter()
  const unregister = t.mock.fn(async () => { events.emit('withdrawing') })
  const listener = await listenMicro({
    host: address.host, services: ['demo'], methods,
    registry: {
      localAddress: undefined,
      discovery: {
        async register({ services }) { return { registered: [...services] } },
        unregister,
      },
    },
  })
  t.after(() => listener.close())
  const peer = await RpcPeer.connect(listener.address)
  t.after(() => peer.close())
  const data = Buffer.from('before shutdown')
  assert.deepEqual(Buffer.from(await peer.request('demo.echo', data)), data)

  /** @type {Promise<void> | undefined} */
  let reentered
  events.once('withdrawing', () => { reentered = listener.close() })
  const withdrawing = once(events, 'withdrawing', { signal: t.signal })
  const closing = listener.close()
  await withdrawing
  await closing
  assert.equal(unregister.mock.callCount(), 1)
  assert.equal(reentered, closing)
  assert.equal(listener.close(), closing)
})

test('waits for the registry confirmation and unregisters before closing the listener', async (t) => {
  const app = new Context()
  const events = new EventEmitter()
  const binding = once(events, 'binding')
  const bound = once(events, 'bound')
  const registering = once(events, 'registering')
  const confirmed = once(events, 'confirmed')
  const lifecycle = /** @type {string[]} */ ([])
  const close = t.mock.fn(async () => { lifecycle.push('closed') })
  const listen = t.mock.method(RpcServer, 'listen', async (/** @type {RpcServerOptions} */ options) => {
    events.emit('binding', options)
    await bound
    return { address, close }
  })
  t.after(async () => {
    events.emit('bound')
    events.emit('confirmed')
    await app.fiber.dispose()
  })

  await provideRegistry(t, app, {
    async register(request) {
      assert.deepEqual(request, listenerOptions)
      events.emit('registering')
      await confirmed
      return { registered: [...request.services] }
    },
    async unregister(request) {
      assert.deepEqual(request, listenerOptions)
      lifecycle.push('unregistered')
    },
  })

  const fiber = app.plugin(microListener, { ...listenerOptions, keepAliveInitialDelayMs: 500 })
  await fiber.await()
  assert.equal(listen.mock.callCount(), 0)

  app.provide('microControllers', methods)
  const ready = t.mock.fn()
  const activation = fiber.await().then(ready)
  const [options] = await binding
  assert.equal(options.methods, methods)
  assert.equal(options.host, address.host)
  assert.equal(options.port, address.port)
  assert.equal(options.keepAliveInitialDelayMs, 500)
  assert.equal(ready.mock.callCount(), 0)

  events.emit('bound')
  await registering
  assert.equal(ready.mock.callCount(), 0)
  events.emit('confirmed')
  await activation
  await fiber.dispose()
  assert.deepEqual(lifecycle, ['unregistered', 'closed'])
})

test('reports a bind error through Fiber.await()', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  const error = Object.assign(new Error('port already in use'), { code: 'EADDRINUSE' })
  t.mock.method(RpcServer, 'listen', async () => { throw error })

  await provideRegistry(t, app)
  app.provide('microControllers', methods)
  await assert.rejects(app.plugin(microListener, listenerOptions).await(), (reason) => reason === error)
})

test('uses a local IPv4 and registers the assigned port when MICRO_HOST is blank', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  process.env.MICRO_HOST = '  '
  const register = t.mock.fn(async (/** @type {import('@ainess/registry-client').RegistrationRequest} */ request) => {
    assert.ok(isIPv4(request.host))
    assert.equal(request.port, 30071)
    return { registered: [...request.services] }
  })
  const listen = t.mock.method(RpcServer, 'listen', async (/** @type {RpcServerOptions} */ options) => {
    assert.ok(isIPv4(options.host))
    assert.equal(options.port, 0)
    return { address: { host: options.host, port: 30071 }, async close() {} }
  })
  await provideRegistry(t, app, { register })
  app.provide('microControllers', methods)
  await app.plugin(microListener, { services: ['demo'] }).await()
  assert.equal(listen.mock.callCount(), 1)
  assert.deepEqual(register.mock.calls[0].arguments[0], {
    host: listen.mock.calls[0].arguments[0].host, port: 30071, services: ['demo'],
  })
})

test('registers the startup host and prefers an explicit host over MICRO_HOST', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  process.env.MICRO_HOST = ' localhost '
  /** @type {import('@ainess/registry-client').RegistrationRequest[]} */
  const registrations = []
  const listen = t.mock.method(RpcServer, 'listen', async (/** @type {RpcServerOptions} */ { host, port }) => ({
    address: { host: host === 'localhost' ? '::1' : host, port: port || 30071 },
    async close() {},
  }))
  await provideRegistry(t, app, {
    async register(request) {
      registrations.push(request)
      return { registered: [...request.services] }
    },
  }, '100.64.0.42')
  app.provide('microControllers', methods)

  const listener = app.plugin(microListener, { services: ['demo'] })
  await listener.await()
  assert.equal(listen.mock.calls[0].arguments[0].host, 'localhost')
  assert.equal(listen.mock.calls[0].arguments[0].port, 0)
  await listener.dispose()

  await app.plugin(microListener, listenerOptions).await()
  assert.equal(listen.mock.calls[1].arguments[0].host, address.host)
  assert.equal(listen.mock.calls[1].arguments[0].port, address.port)
  assert.deepEqual(registrations, [
    { host: 'localhost', port: 30071, services: ['demo'] },
    listenerOptions,
  ])
})

test('selects the registration IPv4 once before binding each wildcard host', async (t) => {
  const app = new Context()
  const interfaces = t.mock.method(os, 'networkInterfaces', () => ({}))
  syncBuiltinESMExports()
  t.after(async () => {
    interfaces.mock.restore()
    syncBuiltinESMExports()
    await app.fiber.dispose()
  })
  /** @type {number[]} */
  const scansAtBind = []
  const boundPort = 30074
  t.mock.method(RpcServer, 'listen', async (/** @type {RpcServerOptions} */ { host }) => {
    scansAtBind.push(interfaces.mock.callCount())
    return { address: { host: host === '0.0.0.0' ? host : '::', port: boundPort }, async close() {} }
  })
  await provideRegistry(t, app, {
    async register(request) {
      assert.deepEqual(request, { host: '127.0.0.1', port: boundPort, services: ['demo'] })
      return { registered: [...request.services] }
    },
  }, '127.0.0.1')
  app.provide('microControllers', methods)

  for (const host of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '']) {
    const options = { host, port: 0, services: ['demo'], advertiseHost: 'legacy.invalid' }
    const listener = app.plugin(microListener, options)
    await listener.await()
    await listener.dispose()
  }
  assert.deepEqual(scansAtBind, [1, 2, 3, 4])
  assert.equal(interfaces.mock.callCount(), 4)
})

test('prefers the network interface used to reach Registry over other interfaces', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  const routedHost = '100.64.0.42'
  const bound = { host: routedHost, port: 30072 }
  t.mock.method(RpcServer, 'listen', async (/** @type {RpcServerOptions} */ options) => {
    assert.equal(options.host, routedHost)
    return { address: bound, async close() {} }
  })
  await provideRegistry(t, app, {
    async register(request) {
      assert.deepEqual(request, { ...bound, services: ['demo'] })
      return { registered: ['demo'] }
    },
  }, '::ffff:' + routedHost)
  app.provide('microControllers', methods)
  await app.plugin(microListener, { services: ['demo'] }).await()
})

test('falls back to a LAN address when the Registry route uses a VPN benchmarking address', async (t) => {
  const app = new Context()
  const local = '192.168.50.2'
  /** @param {string} address @returns {import('node:os').NetworkInterfaceInfo} */
  const info = (address) => ({
    address, family: 'IPv4', internal: false, netmask: '255.255.255.0', cidr: address + '/24',
    mac: '00:00:00:00:00:00',
  })
  const mocked = t.mock.method(os, 'networkInterfaces', () => ({
    vpn: [info('198.18.0.1')],
    ethernet: [info(local)],
  }))
  const udp = t.mock.method(dgram, 'createSocket')
  syncBuiltinESMExports()
  t.after(async () => {
    mocked.mock.restore()
    udp.mock.restore()
    syncBuiltinESMExports()
    await app.fiber.dispose()
  })
  t.mock.method(RpcServer, 'listen', async (/** @type {RpcServerOptions} */ options) => {
    assert.equal(options.host, local)
    return { address: { host: local, port: 30073 }, async close() {} }
  })
  await provideRegistry(t, app, {}, '::ffff:198.18.0.1')
  app.provide('microControllers', methods)
  await app.plugin(microListener, { services: ['demo'] }).await()
  assert.equal(udp.mock.callCount(), 0)
})

test('a registration error rolls back the bound listener', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  const error = new Error('registration unavailable')
  const close = t.mock.fn(async () => {})
  t.mock.method(RpcServer, 'listen', async () => ({ address, close }))
  await provideRegistry(t, app, { async register() { throw error } })
  app.provide('microControllers', methods)

  await assert.rejects(app.plugin(microListener, listenerOptions).await(), (reason) => reason === error)
  assert.equal(close.mock.callCount(), 1)
})

test('uses the configured service IDs when the listener mounts before the Micro plugin', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  const services = ['discovery-name']
  const register = t.mock.fn(async (/** @type {import('@ainess/registry-client').RegistrationRequest} */ _request) => ({
    registered: services,
  }))
  t.mock.method(RegistryClient, 'connect', async () => ({
    discovery: { register, async unregister() {}, async pick() { return null } },
    async close() {},
  }))
  t.mock.method(RpcServer, 'listen', async () => ({ address, async close() {} }))

  app.provide('microControllers', methods)
  const listener = app.plugin(microListener, address)
  try {
    await app.plugin(micro, { registry: { ...address, port: 9900 }, services }).await()
    await listener.await()
    assert.equal(register.mock.callCount(), 1)
    assert.deepEqual(register.mock.calls[0].arguments[0], { ...address, services })
  } finally {
    await listener.dispose()
  }
})

test('reports missing micro.services before binding a listener', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  const listen = t.mock.method(RpcServer, 'listen', async () => assert.fail('Bound without a service ID'))
  await provideRegistry(t, app)
  app.provide('microControllers', methods)

  await assert.rejects(app.plugin(microListener, address).await(), /micro\.services/)
  assert.equal(listen.mock.callCount(), 0)
})

test('cancels a pending bind when a parent Fiber is disposed during startup', { timeout: 5_000 }, async (t) => {
  const app = new Context()
  const events = new EventEmitter()
  const binding = once(events, 'binding')
  const released = once(events, 'release')
  t.mock.method(RpcServer, 'listen', async (/** @type {RpcServerOptions} */ { signal }) => {
    assert.ok(signal)
    events.emit('binding', signal)
    await Promise.race([once(signal, 'abort'), released])
    throw new RpcError('CANCELLED', 'RPC listener startup cancelled')
  })
  t.after(async () => {
    events.emit('release')
    await app.fiber.dispose()
  })

  await provideRegistry(t, app)
  app.provide('microControllers', methods)
  const parent = app.plugin(async (ctx) => { await ctx.plugin(microListener, listenerOptions).await() })
  const [signal] = await binding
  await parent.dispose()
  assert.equal(signal.aborted, true)
})

test('closes a late bind after the methods provider is withdrawn', async (t) => {
  const app = new Context()
  const events = new EventEmitter()
  const binding = once(events, 'binding')
  const bound = once(events, 'bound')
  const close = t.mock.fn(async () => {})
  t.mock.method(RpcServer, 'listen', async (/** @type {RpcServerOptions} */ { signal }) => {
    events.emit('binding', signal)
    await bound
    return { close }
  })
  t.after(async () => {
    events.emit('bound')
    await app.fiber.dispose()
  })

  await provideRegistry(t, app, { async register() { assert.fail('published a cancelled listener') } })
  const removeMethods = app.provide('microControllers', methods)
  const fiber = app.plugin(microListener, listenerOptions)
  const [signal] = await binding
  const removing = removeMethods()
  events.emit('bound')
  await removing
  await fiber.await()
  assert.equal(signal.aborted, true)
  assert.equal(close.mock.callCount(), 1)
})
