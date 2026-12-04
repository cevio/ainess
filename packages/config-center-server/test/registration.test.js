import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigCenterServer } from '@ainess/config-center-server'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { RpcMode, RpcPeer, RpcServer } from '@ainess/rpc'

test('validates local intervals before attempting a cancelled or offline Registry connection', async () => {
  const socket = await RpcServer.listen({ host: '127.0.0.1', port: 0 })
  const registry = socket.address
  await socket.close()

  for (const option of ['heartbeatMs', 'debounceMs', 'rescanIntervalMs']) {
    for (const signal of [undefined, AbortSignal.abort()]) {
      await assert.rejects(ConfigCenterServer.listen({ registry, [option]: 0, signal }), {
        name: 'RangeError', message: `${option} must be an integer from 1 to 2147483647`,
      })
    }
  }
})

test('a null configuration directory fails before connecting to Registry', async t => {
  const connect = t.mock.method(RegistryClient, 'connect', async () => {
    throw new Error('invalid directory reached the Registry connection')
  })
  await assert.rejects(ConfigCenterServer.listen({
    registry: { host: '127.0.0.1', port: 9900 },
    directory: JSON.parse('null'),
  }), TypeError)
  assert.equal(connect.mock.callCount(), 0)
})

test('cancels pending Registry registration and closes the bound port', { timeout: 5000 }, async (t) => {
  const local = { host: '127.0.0.1', port: 0 }
  const events = new EventEmitter()
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-center-register-'))
  const registry = await RpcServer.listen({
    ...local,
    onPeer(peer) { peer.onClose(() => { events.emit('disconnected') }) },
    methods: [{
      name: 'registry.discovery.register',
      mode: RpcMode.Unary,
      async handle({ data, signal }) {
        events.emit('registering', JSON.parse(new TextDecoder().decode(data)))
        await once(signal, 'abort')
        return new Uint8Array()
      },
    }],
  })

  const controller = new AbortController()
  const registering = once(events, 'registering', { signal: t.signal })
  const startup = ConfigCenterServer.listen({
    ...local, directory, registry: registry.address, signal: controller.signal,
  })
  const outcome = startup.then(() => undefined, (error) => error)
  t.after(async () => {
    controller.abort()
    await registry.close()
    await startup.then((server) => server.close(), () => {})
    await rm(directory, { recursive: true, force: true })
  })

  const [{ host, port, services }] = await registering
  assert.deepEqual(services, ['config-center'])
  const disconnected = once(events, 'disconnected', { signal: AbortSignal.timeout(1500) })
  const reason = new Error('Config center startup cancelled by its host')
  controller.abort(reason)
  const [, error] = await Promise.all([disconnected, outcome])
  assert.equal(error, reason)
  await assert.rejects(async () => {
    const peer = await RpcPeer.connect({ host, port }, { signal: t.signal })
    await peer.close()
  }, { code: 'UNAVAILABLE' })
})

test('a simultaneous startup cancellation preserves an independent bind failure', async t => {
  const local = { host: '127.0.0.1', port: 0 }
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-bind-error-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const registry = await RegistryServer.listen(local)
  t.after(() => registry.close())
  const controller = new AbortController()
  const failure = Object.assign(new Error('address in use'), { code: 'EADDRINUSE' })
  t.mock.method(RpcServer, 'listen', async () => {
    controller.abort()
    throw failure
  })
  await assert.rejects(ConfigCenterServer.listen({
    ...local, directory, registry: registry.address, signal: controller.signal,
  }), error => error === failure)
})

test('an actual bind cancellation returns the startup signal reason', async t => {
  const local = { host: '127.0.0.1', port: 0 }
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-bind-cancelled-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const registry = await RegistryServer.listen(local)
  t.after(() => registry.close())
  const controller = new AbortController()
  const listen = RpcServer.listen
  t.mock.method(RpcServer, 'listen', (/** @type {import('@ainess/rpc').RpcServerOptions} */ options) => {
    controller.abort(NaN)
    return listen(options)
  })
  await assert.rejects(ConfigCenterServer.listen({
    ...local, directory, registry: registry.address, signal: controller.signal,
  }), error => Object.is(error, NaN))
})

test('cancellation immediately after Registry confirmation removes the registration and listener', async t => {
  const local = { host: '127.0.0.1', port: 0 }
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-confirmed-cancel-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const registry = await RegistryServer.listen(local)
  t.after(() => registry.close())
  const inspector = await RegistryClient.connect(registry.address)
  t.after(() => inspector.close())
  const controller = new AbortController()
  const reason = new Error('host stopped after registration confirmation')
  const connect = RegistryClient.connect
  /** @type {import('@ainess/rpc').RpcAddress | undefined} */
  let endpoint
  t.mock.method(RegistryClient, 'connect', /** @type {typeof connect} */ (async (address, options) => {
    const client = await connect(address, options)
    const register = client.discovery.register
    t.mock.method(client.discovery, 'register', /** @type {typeof register} */ (async (request, writeOptions) => {
      const response = await register(request, writeOptions)
      endpoint = { host: request.host, port: request.port }
      queueMicrotask(() => queueMicrotask(() => controller.abort(reason)))
      return response
    }))
    return client
  }))
  await assert.rejects(ConfigCenterServer.listen({
    ...local, directory, registry: registry.address, signal: controller.signal,
  }), error => error === reason)
  assert.ok(endpoint)
  const rebound = await RpcServer.listen(endpoint)
  await rebound.close()
  assert.deepEqual(await inspector.discovery.list({ service: 'config-center' }), [])
})
