import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { micro, microListener } from '@ainess/micro'
import { microFromConfig, microListenerFromConfig } from '@ainess/micro/config-center'
import { microControllers } from '@ainess/micro/controllers'
import { configCenter } from '@ainess/config-center-client'
import {
  configMessageFrames, configWatchMethod, decodeConfigWatchRequest, encodeConfigMessage,
} from '@ainess/config-center-client/protocol'
import { defineApp, use } from '@ainess/framework'
import { RegistryClient, registry as mountRegistry } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { decodeRegistryMessage, encodeRegistryMessage, parseRegistration, registryMethods } from '@ainess/registry-shared'
import { RpcError, RpcMode, RpcPeer, RpcServer } from '@ainess/rpc'
import { Context } from '@deepseek-ai/cordis'

const host = '127.0.0.1'
const encode = (/** @type {string} */ value) => new TextEncoder().encode(value)

/**
 * @param {() => unknown | Promise<unknown>} condition
 * @param {AbortSignal} signal
 */
async function until(condition, signal) {
  while (!await condition()) await delay(15, undefined, { signal })
}

/** @param {(key: string) => import('@ainess/config-center-client').ConfigValue} read */
function openConfig(read, updates = new EventEmitter()) {
  return RpcServer.listen({
    host, port: 0,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ data, signal }) {
        const { subscriptions: [{ paths }] } = decodeConfigWatchRequest(data)
        const key = paths[0][0]
        const event = on(updates, key, { signal })
        let revision = 0
        try {
          yield* configMessageFrames(encodeConfigMessage({
            type: 'snapshot', epoch: 'initial', revision,
            configs: [{ namespace: 'micro', values: [{ path: [key], value: read(key) }] }],
          }))
          for await (const [value] of event) {
            yield* configMessageFrames(encodeConfigMessage({
              type: 'delta', epoch: 'initial', revision: ++revision, namespace: 'micro',
              changes: [{ op: 'set', path: [key], value }],
            }))
          }
        } catch (error) {
          if (!signal.aborted) throw error
        } finally {
          await event.return?.()
        }
      },
    }],
  })
}

test('switches Micro handlers and Registry on one socket and preserves the original listener on a failed bind', {
  timeout: 10_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-config-'))
  const one = join(directory, 'one')
  const two = join(directory, 'two')
  const errors = new EventEmitter()
  const updates = new EventEmitter()
  await Promise.all([mkdir(one), mkdir(two)])
  for (const [path, result] of [[one, 'first'], [two, 'second']]) {
    await writeFile(join(path, 'status.rpc.mjs'), `export default () => ({
      mode: 0,
      handle: () => new TextEncoder().encode(${JSON.stringify(result)}),
    })\n`)
  }

  const first = await RegistryServer.listen({ host, port: 0 })
  const second = await RegistryServer.listen({ host, port: 0 })
  const denied = await RpcServer.listen({
    host, port: 0,
    methods: [{
      name: registryMethods.register, mode: RpcMode.Unary,
      handle() { throw new RpcError('INVALID_ARGUMENT', 'candidate registration denied') },
    }],
  })
  const occupied = await RpcServer.listen({ host, port: 0 })
  const spare = await RpcServer.listen({ host, port: 0 })
  const nextPort = spare.address.port
  await spare.close()
  const inspector = await RegistryClient.connect(first.address)
  const migrated = await RegistryClient.connect(second.address)
  let current = {
    plugin: { registry: { ...first.address }, controllers: { directory: one, prefix: 'yaml' }, services: ['first', 'stable'] },
    listener: { host, port: 0 },
  }
  const server = await openConfig(key => current[/** @type {'plugin' | 'listener'} */ (key)], updates)
  /** @type {import('@ainess/framework').RunningApp | undefined} */
  let running
  t.after(async () => {
    await running?.stop()
    await Promise.all([
      first.close(), second.close(), occupied.close(), denied.close(), server.close(), inspector.close(), migrated.close(),
    ])
    await rm(directory, { recursive: true, force: true })
  })

  running = await defineApp({
    services: false,
    plugins: [
      use(configCenter({ address: server.address, onError: error => { errors.emit('reported', error) } })),
      use(microFromConfig({ namespace: 'micro', paths: [['plugin']] }), {
        controllers: { prefix: 'rpc' },
        registry: { timeoutMs: 2_000 },
      }),
    ],
    entries: [
      use(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] }), {
        keepAliveInitialDelayMs: 3_000,
      }),
    ],
  }).start({ signal: t.signal })
  const [{ port }] = await inspector.discovery.list({ service: 'stable' })
  const { micro: capturedMicro, registryClient: { discovery: capturedDiscovery } } = running.ctx
  const address = { host, port }
  const original = await RpcPeer.connect(address)
  let originalClosed = false
  original.onClose(() => { originalClosed = true })
  t.after(() => original.close())
  const read = async () => new TextDecoder().decode(await original.request('rpc.status'))
  assert.equal(await read(), 'first')

  current.plugin = { ...current.plugin, controllers: { directory: two, prefix: 'ignored' }, services: ['second', 'stable'] }
  updates.emit('plugin', current.plugin)
  await until(async () => (await inspector.discovery.list({ service: 'second' })).length && await read() === 'second', t.signal)
  assert.deepEqual(await inspector.discovery.list({ service: 'stable' }), [address])
  assert.deepEqual(await inspector.discovery.list({ service: 'first' }), [])

  const rejected = once(errors, 'reported', { signal: t.signal })
  updates.emit('plugin', { ...current.plugin, registry: { ...denied.address } })
  assert.match(String((await rejected)[0]), /candidate registration denied/)
  assert.deepEqual(await inspector.discovery.list({ service: 'stable' }), [address])
  assert.equal(await read(), 'second')

  current.plugin = { ...current.plugin, registry: { ...second.address }, services: ['migrated', 'stable'] }
  updates.emit('plugin', current.plugin)
  await until(async () => (await migrated.discovery.list({ service: 'stable' })).length
    && !(await inspector.discovery.list({ service: 'stable' })).length, t.signal)
  assert.deepEqual(await migrated.discovery.list({ service: 'stable' }), [address])
  assert.deepEqual(await capturedDiscovery.list({ service: 'migrated' }), [address])
  assert.deepEqual(new Uint8Array(await capturedMicro.request('migrated', 'rpc.status')), encode('second'))
  assert.equal(await read(), 'second')

  const { services: _previousServices, ...paused } = current.plugin
  updates.emit('plugin', paused)
  await until(async () => !(await migrated.discovery.list({ service: 'stable' })).length, t.signal)
  assert.equal(await read(), 'second')
  updates.emit('plugin', current.plugin)
  await until(async () => (await migrated.discovery.list({ service: 'stable' })).length, t.signal)

  const failure = once(errors, 'reported', { signal: t.signal })
  updates.emit('listener', { host, port: occupied.address.port })
  const [error] = await failure
  assert.equal(error.code, 'EADDRINUSE')
  assert.deepEqual(await migrated.discovery.list({ service: 'stable' }), [address])
  assert.equal(await read(), 'second')

  updates.emit('listener', { host, port: nextPort })
  const replacement = { host, port: nextPort }
  await until(async () => {
    const entries = await migrated.discovery.list({ service: 'stable' })
    return entries.length === 1 && entries[0].port === nextPort
  }, t.signal)
  await until(() => originalClosed, t.signal)
  const active = await RpcPeer.connect(replacement)
  let activeClosed = false
  active.onClose(() => { activeClosed = true })
  t.after(() => active.close())
  assert.deepEqual(new Uint8Array(await active.request('rpc.status')), encode('second'))
  await running.stop()
  assert.deepEqual(await migrated.discovery.list({ service: 'stable' }), [])
  await until(() => activeClosed, t.signal)
})

for (const configured of ['plugin', 'listener']) {
  test(`combines the configured Micro ${configured} with a fixed entry`, { timeout: 5_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-mixed-'))
    await writeFile(join(directory, 'echo.rpc.mjs'), 'export default () => ({ mode: 0, handle: ({ data }) => data })')
    const registry = await RegistryServer.listen({ host, port: 0 })
    const inspector = await RegistryClient.connect(registry.address)
    const updates = new EventEmitter()
    const selected = { registry: { ...registry.address }, controllers: { directory }, services: ['first'] }
    const server = await openConfig(key => key === 'plugin' ? selected : { host }, updates)
    const plugin = configured === 'plugin'
      ? use(microFromConfig({ namespace: 'micro', paths: [['plugin']] }))
      : use(micro, selected)
    const listener = configured === 'listener'
      ? use(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] }))
      : use(microListener, { host })
    /** @type {import('@ainess/framework').RunningApp | undefined} */
    let running
    t.after(async () => {
      await running?.stop()
      await Promise.all([inspector.close(), registry.close(), server.close()])
      await rm(directory, { recursive: true, force: true })
    })
    running = await defineApp({
      services: false,
      plugins: [use(configCenter({ address: server.address })), plugin],
      entries: [listener],
    }).start({ signal: t.signal })
    const [address] = await inspector.discovery.list({ service: 'first' })
    assert.ok(address)
    const peer = await RpcPeer.connect(address)
    t.after(() => peer.close())
    if (configured === 'plugin') {
      updates.emit('plugin', { ...selected, services: ['second', 'first'] })
      await until(async () => (await inspector.discovery.list({ service: 'second' })).length, t.signal)
      assert.deepEqual(await inspector.discovery.list({ service: 'second' }), [address])
    }
    assert.deepEqual(new Uint8Array(await peer.request('echo', encode('still open'))), encode('still open'))
    await running.stop()
    assert.deepEqual(await inspector.discovery.list({ service: 'first' }), [])
    assert.deepEqual(await inspector.discovery.list({ service: 'second' }), [])
  })
}

test('configured Controllers receive their own Registry and the current service IDs', { timeout: 5_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-controller-provider-'))
  await writeFile(join(directory, 'status.rpc.mjs'), `export default ctx => {
    const [{ address }, services] = [ctx.registryServer, ctx.microServices]
    return { mode: 0, handle: () => new TextEncoder().encode(JSON.stringify({ address, services })) }
  }`)
  const plugin = { registry: { host, port: 0, listen: true }, controllers: { directory }, services: ['before'] }
  const changes = new EventEmitter()
  const errors = new EventEmitter()
  const config = await openConfig(() => plugin, changes)
  t.after(async () => {
    await config.close()
    await rm(directory, { recursive: true, force: true })
  })
  const app = await defineApp({
    services: false,
    startupTimeoutMs: 1_000,
    plugins: [
      use(configCenter({ address: config.address, onError: error => { errors.emit('reported', error) } })),
      use(microFromConfig({ namespace: 'micro', paths: [['plugin']] }), {
        controllers: { inject: ['registryServer', 'microServices'] },
      }),
    ],
    entries: [use(microListener, { host })],
  }).start({ signal: t.signal })
  t.after(() => app.stop())
  const [endpoint] = await app.ctx.registryClient.discovery.list({ service: 'before' })
  const peer = await RpcPeer.connect(endpoint)
  t.after(() => peer.close())
  const read = async () => JSON.parse(new TextDecoder().decode(await peer.request('status')))
  const address = app.ctx.registryServer.address
  assert.deepEqual(await read(), { address, services: ['before'] })

  const rejected = once(errors, 'reported', { signal: t.signal })
  changes.emit('plugin', { registry: plugin.registry, controllers: plugin.controllers })
  const [error] = await rejected
  assert.match(String(error), /require.*microServices/)
  assert.deepEqual(await read(), { address, services: ['before'] })

  changes.emit('plugin', { ...plugin, services: ['after'] })
  await until(async () => (await read()).services.includes('after'), t.signal)
  assert.deepEqual(await read(), { address, services: ['after'] })
  assert.deepEqual(await app.ctx.registryClient.discovery.list({ service: 'after' }), [endpoint])
})

test('isolated Micro instances select their listener owners from their own Registry', { timeout: 5_000 }, async t => {
  const registry = await RegistryServer.listen({ host, port: 0 })
  const replacement = await RegistryServer.listen({ host, port: 0 })
  const plugin = { registry: { ...registry.address } }
  const changes = new EventEmitter()
  const config = await openConfig(key => key === 'plugin' ? plugin : { host }, changes)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([registry.close(), replacement.close(), config.close()])
  })
  await ctx.plugin(configCenter({ address: config.address })).await()
  async function mount(/** @type {string} */ id, /** @type {boolean} */ configuredListener) {
    const scope = ctx.isolate('micro').isolate('registryClient').isolate('registryServer')
      .isolate('microServices').isolate('microControllers')
    scope.provide('microControllers', [])
    await scope.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] }), { services: [id] }).await()
    if (configuredListener) {
      await scope.plugin(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] })).await()
    } else {
      await scope.plugin(microListener, { host }).await()
    }
    return scope
  }
  const first = await mount('first', false)
  const second = await mount('second', true)
  const before = await RegistryClient.connect(registry.address)
  const after = await RegistryClient.connect(replacement.address)
  t.after(() => Promise.all([before.close(), after.close()]))
  const firstEndpoint = await before.discovery.list({ service: 'first' })
  const secondEndpoint = await before.discovery.list({ service: 'second' })
  assert.equal(firstEndpoint.length, 1)
  assert.equal(secondEndpoint.length, 1)
  assert.notDeepEqual(firstEndpoint, secondEndpoint)
  assert.notEqual(first.registryClient, second.registryClient)

  changes.emit('plugin', { registry: { ...replacement.address } })
  await until(async () => !(await before.discovery.list({ service: 'first' })).length
    && !(await before.discovery.list({ service: 'second' })).length, t.signal)
  assert.deepEqual(await after.discovery.list({ service: 'first' }), firstEndpoint)
  assert.deepEqual(await after.discovery.list({ service: 'second' }), secondEndpoint)
})

for (const managed of [false, true]) {
  test(`retries injected service ID updates with a ${managed ? 'configured' : 'fixed'} Registry`, {
    timeout: 5_000,
  }, async t => {
    const registry = await RegistryServer.listen({ host, port: 0 })
    const inspector = await RegistryClient.connect(registry.address)
    const plugin = { registry: { ...registry.address } }
    const listener = { host, services: ['before'] }
    const config = await openConfig(key => key === 'plugin' ? plugin : listener)
    const ctx = new Context()
    t.after(async () => {
      await ctx.fiber.dispose()
      await Promise.all([inspector.close(), registry.close(), config.close()])
    })
    await ctx.plugin(configCenter({ address: config.address })).await()
    ctx.provide('microControllers', [])
    if (managed) await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
    else await ctx.plugin(mountRegistry, { address: registry.address }).await()

    const scope = ctx.isolate('microServices')
    await scope.plugin(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] })).await()
    const [endpoint] = await inspector.discovery.list({ service: 'before' })
    assert.ok(endpoint)
    let attempts = 0
    const request = RpcPeer.prototype.request
    /** @this {RpcPeer} @param {Parameters<typeof request>} args */
    function failFirstRegistration(...args) {
      const [name, data] = args
      if (name === registryMethods.register && data && parseRegistration(decodeRegistryMessage(data)).services.includes('after')) {
        if (++attempts === 1) return Promise.reject(new RpcError('UNAVAILABLE', 'temporary registration failure'))
      }
      return request.apply(this, args)
    }
    t.mock.method(RpcPeer.prototype, 'request', failFirstRegistration)
    scope.provide('microServices', ['after'])
    await until(async () => (await inspector.discovery.list({ service: 'after' })).length &&
      !(await inspector.discovery.list({ service: 'before' })).length, AbortSignal.timeout(1_500))
    assert.deepEqual(await inspector.discovery.list({ service: 'after' }), [endpoint])
    assert.ok(attempts >= 2)
  })
}

test('a fixed listener participates in an opt-in Registry handoff without changing its socket', {
  timeout: 5_000,
}, async t => {
  const host = '127.0.0.1'
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-fixed-handoff-'))
  await writeFile(join(directory, 'echo.rpc.mjs'), 'export default () => ({ mode: 0, handle: ({ data }) => data })')
  const first = await RegistryServer.listen({ host, port: 0 })
  const second = await RegistryServer.listen({ host, port: 0 })
  const before = await RegistryClient.connect(first.address)
  const after = await RegistryClient.connect(second.address)
  const options = { registry: { ...first.address }, controllers: { directory }, services: ['same'] }
  const updates = new EventEmitter()
  const config = await openConfig(() => options, updates)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([config.close(), before.close(), after.close(), first.close(), second.close()])
    await rm(directory, { recursive: true, force: true })
  })
  await ctx.plugin(configCenter({ address: config.address })).await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  await ctx.plugin(microListener, { host }).await()
  const [address] = await before.discovery.list({ service: 'same' })
  const peer = await RpcPeer.connect(address)
  t.after(() => peer.close())
  assert.equal(new TextDecoder().decode(await peer.request('echo', encode('old methods'))), 'old methods')

  updates.emit('plugin', { ...options, registry: { ...second.address }, controllers: { directory, prefix: 'next' } })
  await until(async () => (await after.discovery.list({ service: 'same' })).length
    && !(await before.discovery.list({ service: 'same' })).length, t.signal)
  assert.deepEqual(await after.discovery.list({ service: 'same' }), [address])
  assert.equal(new TextDecoder().decode(await peer.request('next.echo', encode('same peer'))), 'same peer')
  await assert.rejects(peer.request('echo'), { code: 'NOT_FOUND' })
})

test('withdraws and reloads configured methods in place when an injected dependency changes', {
  timeout: 5_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-dependency-'))
  await writeFile(join(directory, 'status.rpc.mjs'), `export default ctx => {
    const resource = ctx.microTestResource
    return {
      mode: ${RpcMode.ServerStream},
      async *handle() {
        yield new TextEncoder().encode(resource.read())
        await resource.afterFirst
        yield new TextEncoder().encode(resource.read())
      },
    }
  }`)
  const registry = await RegistryServer.listen({ host, port: 0 })
  const inspector = await RegistryClient.connect(registry.address)
  const plugin = { registry: { ...registry.address }, controllers: { directory }, services: ['dependent'] }
  const listener = { host }
  const server = await openConfig(key => key === 'plugin' ? plugin : listener)
  let resume = () => {}
  const pause = new Promise(resolve => { resume = () => resolve(undefined) })
  let oldClosed = false
  /** @type {import('@deepseek-ai/cordis').Fiber | undefined} */
  let owner
  /** @type {(() => void) | undefined} */
  let withdraw
  /** @type {import('@ainess/framework').RunningApp | undefined} */
  let running
  t.after(async () => {
    resume()
    await running?.stop()
    await Promise.all([inspector.close(), registry.close(), server.close()])
    await rm(directory, { recursive: true, force: true })
  })
  running = await defineApp({
    services: false,
    plugins: [
      use(configCenter({ address: server.address })),
      use(ctx => {
        owner = ctx.fiber
        withdraw = ctx.provide('microTestResource', {
          read: () => {
            if (oldClosed) throw new Error('dependents received a closed resource')
            return 'old'
          },
          afterFirst: pause,
        })
        ctx.effect(() => () => { oldClosed = true })
      }),
      use(microFromConfig({ namespace: 'micro', paths: [['plugin']] }), {
        controllers: { inject: ['microTestResource'] },
      }),
    ],
    entries: [use(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] }))],
  }).start({ signal: t.signal })
  const [address] = await inspector.discovery.list({ service: 'dependent' })
  const peer = await RpcPeer.connect(address)
  t.after(() => peer.close())
  const old = peer.stream('status', { signal: t.signal })
  assert.equal(new TextDecoder().decode((await old.next()).value), 'old')
  assert.ok(owner)
  assert.ok(withdraw)
  const initialOwner = owner
  const disposing = Promise.resolve(withdraw()).then(() => initialOwner.dispose())
  await until(() => !running?.ctx.get('microTestResource'), t.signal)
  await assert.rejects(peer.stream('status', { signal: t.signal }).next(), { code: 'NOT_FOUND' })
  assert.equal(oldClosed, false)
  await running.ctx.plugin(ctx => {
    ctx.provide('microTestResource', { read: () => 'new', afterFirst: Promise.resolve() })
  }).await()
  resume()
  assert.equal(new TextDecoder().decode((await old.next()).value), 'old')
  assert.equal((await old.next()).done, true)
  await disposing
  assert.equal(oldClosed, true)
  await until(async () => {
    const stream = peer.stream('status', { signal: t.signal })
    try {
      return new TextDecoder().decode((await stream.next()).value) === 'new'
    } catch (error) {
      if (error instanceof RpcError && error.code === 'NOT_FOUND') return false
      throw error
    } finally {
      await stream.return()
    }
  }, t.signal)
  assert.deepEqual(await inspector.discovery.list({ service: 'dependent' }), [address])
})

test('keeps applying Micro changes while old streams retain their shared Registry', { timeout: 5_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-overlapping-retirement-'))
  const directories = ['first', 'second', 'third'].map(name => join(directory, name))
  for (const [index, path] of directories.entries()) {
    await mkdir(path)
    await writeFile(join(path, 'status.rpc.mjs'), `export default () => ({ mode: 0,
      handle: () => new TextEncoder().encode('${index}'),
    })`)
  }
  await writeFile(join(directories[0], 'events.rpc.mjs'), `export default ctx => {
    const registry = ctx.registryClient
    return { mode: ${RpcMode.ServerStream}, async *handle() {
      yield new TextEncoder().encode('open')
      await ctx.microAuditDrain
      await registry.discovery.list({ service: 'retired' })
      yield new TextEncoder().encode('done')
    } }
  }`)
  const first = await RegistryServer.listen({ host, port: 0 })
  const third = await RegistryServer.listen({ host, port: 0 })
  const changes = new EventEmitter()
  const plugin = { registry: { ...first.address }, services: ['streaming'], controllers: { directory: directories[0] } }
  const config = await openConfig(() => plugin, changes)
  let release = () => {}
  const held = new Promise(resolve => { release = () => resolve(undefined) })
  const ctx = new Context()
  /** @type {RpcPeer | undefined} */
  let peer
  t.after(async () => {
    release()
    await peer?.close()
    await ctx.fiber.dispose()
    await Promise.all([first.close(), third.close(), config.close()])
    await rm(directory, { recursive: true, force: true })
  })
  ctx.provide('microAuditDrain', held)
  await ctx.plugin(configCenter({ address: config.address })).await()
  const connections = t.mock.method(RegistryClient, 'connect')
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] }), {
    controllers: { inject: ['registryClient', 'microAuditDrain'] },
  }).await()
  const oldRegistry = await connections.mock.calls[0].result
  assert.ok(oldRegistry)
  await ctx.plugin(microListener, { host }).await()
  const [endpoint] = await ctx.registryClient.discovery.list({ service: 'streaming' })
  const connection = peer = await RpcPeer.connect(endpoint)
  const stream = connection.stream('events')[Symbol.asyncIterator]()
  const read = async () => new TextDecoder().decode(await connection.request('status'))
  assert.equal(new TextDecoder().decode((await stream.next()).value ?? undefined), 'open')
  changes.emit('plugin', { ...plugin, controllers: { directory: directories[1] } })
  await until(async () => await read() === '1', t.signal)
  assert.equal(connections.mock.callCount(), 1)
  changes.emit('plugin', { ...plugin, registry: { ...third.address }, controllers: { directory: directories[2] } })
  await until(async () => await read() === '2', AbortSignal.timeout(1_500))
  assert.deepEqual(await ctx.registryClient.discovery.list({ service: 'streaming' }), [endpoint])
  assert.equal(oldRegistry.state, 'ready')

  release()
  assert.equal(new TextDecoder().decode((await stream.next()).value ?? undefined), 'done')
  assert.equal((await stream.next()).done, true)
  await until(() => oldRegistry.state === 'closed', t.signal)
  assert.equal(await read(), '2')
})

test('rejects an external Registry address owned by a still-draining generation', { timeout: 5_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-retiring-registry-'))
  await writeFile(join(directory, 'events.rpc.mjs'), `export default ctx => ({
    mode: ${RpcMode.ServerStream}, async *handle() {
      yield new TextEncoder().encode('open')
      await ctx.microAuditDrain
      yield new TextEncoder().encode('done')
    },
  })`)
  const initial = { registry: { host, port: 0, listen: true }, services: ['original'], controllers: { directory } }
  const changes = new EventEmitter()
  const events = new EventEmitter()
  const config = await openConfig(() => initial, changes)
  const external = await RegistryServer.listen({ host, port: 0 })
  const ctx = new Context()
  let release = () => {}
  const draining = new Promise(resolve => { release = () => resolve(undefined) })
  /** @type {RpcPeer | undefined} */
  let peer
  t.after(async () => {
    release()
    await peer?.close()
    await ctx.fiber.dispose()
    await Promise.all([config.close(), external.close(), rm(directory, { recursive: true, force: true })])
  })
  ctx.provide('microAuditDrain', draining)
  await ctx.plugin(configCenter({ address: config.address, onError: error => { events.emit('rejected', error) } })).await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] }), {
    controllers: { inject: ['microAuditDrain'] },
  }).await()
  const retiring = ctx.registryServer
  const retiringAddress = retiring.address
  const closed = t.mock.method(retiring, 'close')
  await ctx.plugin(microListener, { host }).await()
  const [endpoint] = await ctx.registryClient.discovery.list({ service: 'original' })
  peer = await RpcPeer.connect(endpoint)
  const stream = peer.stream('events')[Symbol.asyncIterator]()
  assert.equal(new TextDecoder().decode((await stream.next()).value ?? undefined), 'open')
  ctx.on('internal/service', (key, value) => {
    if (key === 'microServices' && value?.length) events.emit(value[0])
  })

  const moved = once(events, 'replacement', { signal: t.signal })
  changes.emit('plugin', { ...initial, registry: { ...external.address }, services: ['replacement'] })
  await moved
  assert.deepEqual(retiring.address, retiringAddress)
  const rejected = once(events, 'rejected', { signal: t.signal })
  const accepted = once(events, 'dangling', { signal: t.signal })
  changes.emit('plugin', { ...initial, registry: { ...retiringAddress }, services: ['dangling'] })
  const [result] = await Promise.race([rejected, accepted.then(() => ['published the retiring Registry'])])
  assert.match(String(result), /external Registry.*embedded Registry/)

  release()
  assert.equal(new TextDecoder().decode((await stream.next()).value ?? undefined), 'done')
  assert.equal((await stream.next()).done, true)
  await until(() => closed.mock.callCount() === 1, t.signal)
  await closed.mock.calls[0].result
  assert.throws(() => retiring.address, { code: 'UNAVAILABLE' })
  assert.deepEqual(await ctx.registryClient.discovery.list({ service: 'replacement' }), [endpoint])
})

test('Micro times out a pending Controller replacement and applies the latest candidate', { timeout: 5_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-pending-replacement-'))
  await writeFile(join(directory, 'status.rpc.mjs'), 'export default () => ({ mode: 0, handle: () => new Uint8Array() })')
  const registry = await RegistryServer.listen({ host, port: 0 })
  const changes = new EventEmitter()
  const events = new EventEmitter()
  const plugin = { registry: { ...registry.address }, services: ['orders'], controllers: { directory } }
  const config = await openConfig(() => plugin, changes)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([registry.close(), config.close()])
    await rm(directory, { recursive: true, force: true })
  })
  await ctx.plugin(configCenter({ address: config.address, onError: error => { events.emit('failure', error) } })).await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] }), { switchTimeoutMs: 250 }).await()
  ctx.on('internal/plugin', fiber => {
    if (Object.hasOwn(fiber.inject, 'missingMicroAuditDependency')) events.emit('waiting')
  })
  const signal = AbortSignal.timeout(1_500)
  const waiting = once(events, 'waiting', { signal })
  const failed = once(events, 'failure', { signal })
  void failed.catch(() => {})
  changes.emit('plugin', { ...plugin, controllers: { directory, inject: ['missingMicroAuditDependency'] } })
  await waiting
  assert.deepEqual(ctx.microControllers.map(method => method.name), ['status'])
  changes.emit('plugin', { ...plugin, controllers: { directory, prefix: 'latest' } })
  assert.match(String((await failed)[0]), /Micro configuration switch timed out/)
  await until(() => ctx.microControllers[0]?.name === 'latest.status', signal)
})

test('a managed fixed listener cancels a late bind when its Controller provider is withdrawn', {
  timeout: 5_000,
}, async t => {
  const registry = await RegistryServer.listen({ host, port: 0 })
  const plugin = { registry: { ...registry.address }, services: ['orders'] }
  const config = await openConfig(() => plugin)
  const ctx = new Context()
  let release = () => {}
  const bound = new Promise(resolve => { release = () => resolve(undefined) })
  const events = new EventEmitter()
  const started = once(events, 'binding', { signal: t.signal })
  t.after(async () => {
    release()
    await ctx.fiber.dispose()
    await Promise.all([registry.close(), config.close()])
  })
  await ctx.plugin(configCenter({ address: config.address })).await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  const withdraw = ctx.provide('microControllers', [])
  const writes = t.mock.method(RpcPeer.prototype, 'request')
  const rawListen = RpcServer.listen
  t.mock.method(RpcServer, 'listen', async (/** @type {import('@ainess/rpc').RpcServerOptions} */ options) => {
    events.emit('binding', options.signal)
    await bound
    return rawListen.call(RpcServer, options)
  })
  const listener = ctx.plugin(microListener, { host })
  const [signal] = await started
  const removed = Promise.resolve(withdraw())
  const abortedBeforeBind = signal?.aborted
  release()
  await removed
  await listener.await()
  assert.equal(abortedBeforeBind, true)
  assert.equal(writes.mock.calls.some(call => call.arguments[0] === registryMethods.register), false)
})

for (const replacement of ['configuration change', 'dependency withdrawal']) {
  test(`stops while a retired method ignores cancellation after ${replacement}`, { timeout: 5_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-retired-'))
    const first = join(directory, 'first')
    const second = join(directory, 'second')
    await Promise.all([mkdir(first), mkdir(second)])
    await writeFile(join(first, 'status.rpc.mjs'), `export default ctx => {
      const work = ctx.microAuditWork
      return { mode: 0, async handle() {
        work.enter()
        await work.pending
        return new TextEncoder().encode('previous')
      } }
    }`)
    await writeFile(join(second, 'status.rpc.mjs'), `export default () => ({
      mode: 0, handle: () => new TextEncoder().encode('active'),
    })`)

    let enter = () => {}
    let finish = () => {}
    let withdraw = () => {}
    const entered = new Promise(resolve => { enter = () => resolve(undefined) })
    const pending = new Promise(resolve => { finish = () => resolve(undefined) })
    const registry = await RegistryServer.listen({ host, port: 0 })
    const inspector = await RegistryClient.connect(registry.address)
    const changes = new EventEmitter()
    const plugin = { registry: { ...registry.address }, controllers: { directory: first }, services: ['retired'] }
    const server = await openConfig(key => key === 'plugin' ? plugin : { host }, changes)
    /** @type {import('@ainess/framework').RunningApp | undefined} */
    let app
    t.after(async () => {
      finish()
      await app?.stop()
      await Promise.all([server.close(), registry.close(), inspector.close()])
      await rm(directory, { recursive: true, force: true })
    })
    app = await defineApp({
      services: false,
      plugins: [
        use(configCenter({ address: server.address })),
        use(ctx => { withdraw = ctx.provide('microAuditWork', { enter, pending }) }),
        use(microFromConfig({ namespace: 'micro', paths: [['plugin']] }), {
          controllers: { inject: ['microAuditWork'] },
        }),
      ],
      entries: [use(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] }))],
    }).start({ signal: t.signal })
    const [address] = await inspector.discovery.list({ service: 'retired' })
    const peer = await RpcPeer.connect(address)
    t.after(() => peer.close())
    const old = peer.request('status').catch(error => error)
    await entered
    if (replacement === 'dependency withdrawal') withdraw()
    else changes.emit('plugin', { ...plugin, controllers: { directory: second } })

    await until(async () => {
      try {
        const result = await peer.request('status', { timeoutMs: 30 })
        return new TextDecoder().decode(result) === 'active'
      } catch (error) {
        if (!(error instanceof RpcError)) throw error
        if (error.code === 'NOT_FOUND') return replacement === 'dependency withdrawal'
        if (error.code !== 'DEADLINE_EXCEEDED') throw error
        return false
      }
    }, t.signal)
    const stopped = app.stop()
    assert.equal(await Promise.race([stopped.then(() => true), delay(700, false, { ref: false })]), true)
    assert.ok(await old instanceof RpcError)
    assert.deepEqual(await inspector.discovery.list({ service: 'retired' }), [])
  })
}

test('uses a separately installed Controller directory when the configured Micro omits controllers', {
  timeout: 5_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-independent-'))
  await writeFile(join(directory, 'echo.rpc.mjs'), 'export default () => ({ mode: 0, handle: ({ data }) => data })')
  const registry = await RegistryServer.listen({ host, port: 0 })
  const inspector = await RegistryClient.connect(registry.address)
  const updates = new EventEmitter()
  const errors = new EventEmitter()
  const plugin = { registry: { ...registry.address }, services: ['separate'] }
  const server = await openConfig(key => key === 'plugin' ? plugin : { host }, updates)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([server.close(), registry.close(), inspector.close()])
    await rm(directory, { recursive: true, force: true })
  })
  await ctx.plugin(configCenter({ address: server.address, onError: error => { errors.emit('reported', error) } })).await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  await ctx.plugin(microControllers({ directory })).await()
  await ctx.plugin(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] }), {
    services: ['listener-fallback'],
  }).await()
  const [address] = await inspector.discovery.list({ service: 'separate' })
  const peer = await RpcPeer.connect(address)
  t.after(() => peer.close())
  const request = async () => new TextDecoder().decode(await peer.request('echo', encode('original methods')))
  assert.equal(await request(), 'original methods')
  updates.emit('plugin', { ...plugin, services: ['same-listener'] })
  await until(async () => (await inspector.discovery.list({ service: 'same-listener' })).length, t.signal)
  assert.deepEqual(await inspector.discovery.list({ service: 'same-listener' }), [address])
  assert.equal(await request(), 'original methods')

  const conflict = once(errors, 'reported', { signal: t.signal })
  updates.emit('plugin', { ...plugin, controllers: { directory, prefix: 'changed' }, services: ['rejected'] })
  assert.match(String((await conflict)[0]), /microControllers.*already|microControllers.*registered/)
  assert.deepEqual(await inspector.discovery.list({ service: 'rejected' }), [])
  assert.deepEqual(await inspector.discovery.list({ service: 'same-listener' }), [address])
  assert.equal(await request(), 'original methods')

  updates.emit('plugin', { registry: plugin.registry })
  await until(async () => (await inspector.discovery.list({ service: 'listener-fallback' })).length, t.signal)
  assert.deepEqual(await inspector.discovery.list({ service: 'listener-fallback' }), [address])
  assert.equal(await request(), 'original methods')
})

test('keeps a required service ID injection inactive until configured IDs exist', { timeout: 5_000 }, async t => {
  const registry = await RegistryServer.listen({ host, port: 0 })
  const plugin = { registry: { ...registry.address } }
  const changes = new EventEmitter()
  const server = await openConfig(() => plugin, changes)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([server.close(), registry.close()])
  })
  await ctx.plugin(configCenter({ address: server.address })).await()
  let active = false
  /** @type {(readonly string[])[]} */
  const seen = []
  /** @type {(readonly string[])[]} */
  const cleaned = []
  ctx.plugin({
    inject: ['microServices'],
    apply(child) {
      seen.push(child.microServices)
      active = true
      child.effect(() => () => {
        cleaned.push(child.microServices)
        active = false
      })
    },
  })
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  assert.deepEqual(seen, [])
  changes.emit('plugin', { ...plugin, services: ['supplied'] })
  await until(() => active, t.signal)
  assert.deepEqual(seen, [['supplied']])
  changes.emit('plugin', plugin)
  await until(() => !active, t.signal)
  assert.equal(ctx.get('microServices'), undefined)
  assert.deepEqual(cleaned, [['supplied']])

  changes.emit('plugin', { ...plugin, services: ['restored'] })
  await until(() => active, t.signal)
  assert.deepEqual(seen, [['supplied'], ['restored']])
})

test('does not commit a candidate when starting shutdown from its first Controller publication', {
  timeout: 5_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-first-controller-'))
  const registry = await RegistryServer.listen({ host, port: 0 })
  const changes = new EventEmitter()
  const plugin = { registry: { ...registry.address } }
  const server = await openConfig(() => plugin, changes)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([server.close(), registry.close()])
    await rm(directory, { recursive: true, force: true })
  })
  await ctx.plugin(configCenter({ address: server.address })).await()
  const micro = await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  const stopped = new EventEmitter()
  /** @type {unknown[]} */
  const published = []
  let stopping = false
  ctx.on('internal/service', (key, value) => {
    if (key === 'microControllers' && !stopping) {
      stopping = true
      void micro.dispose().then(() => stopped.emit('closed'))
    }
    if (key === 'microServices' && value !== undefined) published.push(value)
  })
  const closed = once(stopped, 'closed', { signal: t.signal })
  changes.emit('plugin', { ...plugin, controllers: { directory }, services: ['candidate'] })
  await closed
  assert.deepEqual(published, [])
  assert.equal(ctx.get('microControllers'), undefined)
})

for (const configuredListener of [false, true]) {
  test(`a ${configuredListener ? 'configured' : 'fixed'} listener uses its isolated Registry and Controllers`, {
    timeout: 5_000,
  }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-isolated-registry-'))
    await writeFile(join(directory, 'root.rpc.mjs'), 'export default () => ({ mode: 0, handle: ({ data }) => data })')
    const rootRegistry = await RegistryServer.listen({ host, port: 0 })
    const localRegistry = await RegistryServer.listen({ host, port: 0 })
    const rootClient = await RegistryClient.connect(rootRegistry.address)
    const localClient = await RegistryClient.connect(localRegistry.address)
    const plugin = { registry: { ...rootRegistry.address }, controllers: { directory }, services: ['root'] }
    const server = await openConfig(key => key === 'plugin' ? plugin : { host })
    const ctx = new Context()
    t.after(async () => {
      await ctx.fiber.dispose()
      await Promise.all([rootClient.close(), localClient.close(), rootRegistry.close(), localRegistry.close(), server.close()])
      await rm(directory, { recursive: true, force: true })
    })
    await ctx.plugin(configCenter({ address: server.address })).await()
    await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
    const scope = ctx.isolate('registryClient').isolate('microControllers').isolate('microServices')
    await scope.plugin(child => {
      child.provide('registryClient', localClient)
      child.provide('microControllers', [{ name: 'scoped', mode: RpcMode.Unary, handle: () => encode('local') }])
    }).await()
    const listen = configuredListener
      ? microListenerFromConfig({ namespace: 'micro', paths: [['listener']] })
      : microListener
    await scope.plugin(listen, { host, services: ['local'] }).await()
    const [address] = await localClient.discovery.list({ service: 'local' })
    assert.ok(address)
    assert.deepEqual(await rootClient.discovery.list({ service: 'root' }), [])
    const peer = await RpcPeer.connect(address)
    t.after(() => peer.close())
    assert.equal(new TextDecoder().decode(await peer.request('scoped')), 'local')
    await assert.rejects(peer.request('root'), { code: 'NOT_FOUND' })
  })
}

test('retains scoped Controllers and ID selection during a shared Registry handoff', { timeout: 5_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-scoped-controllers-'))
  await writeFile(join(directory, 'root.rpc.mjs'), 'export default () => ({ mode: 0, handle: ({ data }) => data })')
  const first = await RegistryServer.listen({ host, port: 0 })
  const second = await RegistryServer.listen({ host, port: 0 })
  const initial = await RegistryClient.connect(first.address)
  const next = await RegistryClient.connect(second.address)
  const plugin = { registry: { ...first.address }, controllers: { directory }, services: ['root'] }
  const changes = new EventEmitter()
  const server = await openConfig(key => key === 'plugin' ? plugin : { host }, changes)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([initial.close(), next.close(), first.close(), second.close(), server.close()])
    await rm(directory, { recursive: true, force: true })
  })
  await ctx.plugin(configCenter({ address: server.address })).await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  const scope = ctx.isolate('microControllers').isolate('microServices')
  await scope.plugin(child => {
    child.provide('microControllers', [{ name: 'scoped', mode: RpcMode.Unary, handle: () => encode('local') }])
  }).await()
  await scope.plugin(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] }), {
    services: ['fallback'],
  }).await()
  const [address] = await initial.discovery.list({ service: 'fallback' })
  assert.ok(address)
  assert.deepEqual(await initial.discovery.list({ service: 'root' }), [])
  const peer = await RpcPeer.connect(address)
  t.after(() => peer.close())
  assert.equal(new TextDecoder().decode(await peer.request('scoped')), 'local')

  const ids = await scope.plugin(child => { child.provide('microServices', ['scoped']) }).await()
  await until(async () => (await initial.discovery.list({ service: 'scoped' })).length, t.signal)
  assert.deepEqual(await initial.discovery.list({ service: 'fallback' }), [])
  changes.emit('plugin', { ...plugin, registry: { ...second.address }, controllers: { directory, prefix: 'changed' } })
  await until(async () => (await next.discovery.list({ service: 'scoped' })).length
    && !(await initial.discovery.list({ service: 'scoped' })).length, t.signal)
  assert.deepEqual(await next.discovery.list({ service: 'scoped' }), [address])
  assert.equal(new TextDecoder().decode(await peer.request('scoped')), 'local')
  await assert.rejects(peer.request('changed.root'), { code: 'NOT_FOUND' })

  await ids.dispose()
  await until(async () => (await next.discovery.list({ service: 'fallback' })).length, t.signal)
  assert.deepEqual(await next.discovery.list({ service: 'scoped' }), [])
  assert.deepEqual(await next.discovery.list({ service: 'fallback' }), [address])
})

test('reports an observer failure and the old registration retirement error after committing the new IDs', {
  timeout: 5_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-retirement-errors-'))
  const registry = await RpcServer.listen({ host, port: 0, methods: [{
    name: registryMethods.register,
    mode: RpcMode.Unary,
    handle({ data }) {
      return encodeRegistryMessage({ registered: parseRegistration(decodeRegistryMessage(data)).services })
    },
  }, {
    name: registryMethods.unregister,
    mode: RpcMode.Unary,
    async handle({ data }) {
      const { services } = parseRegistration(decodeRegistryMessage(data))
      if (services.includes('before')) {
        await delay(10)
        throw new RpcError('INTERNAL', 'old registration retirement failed')
      }
      return encodeRegistryMessage({ removed: services })
    },
  }] })
  const updates = new EventEmitter()
  const errors = new EventEmitter()
  const plugin = { registry: { ...registry.address }, controllers: { directory }, services: ['before'] }
  const server = await openConfig(() => plugin, updates)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([server.close(), registry.close()])
    await rm(directory, { recursive: true, force: true })
  })
  await ctx.plugin(configCenter({ address: server.address, onError: error => { errors.emit('reported', error) } })).await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  await ctx.plugin(microListener, { host }).await()

  let failed = false
  ctx.on('internal/service', (key, value) => {
    if (key === 'microServices' && Array.isArray(value) && value.includes('after') && !failed) {
      failed = true
      throw new Error('publication observer failed')
    }
  })
  const changeError = once(errors, 'reported', { signal: t.signal })
  updates.emit('plugin', { ...plugin, services: ['after'] })
  const [error] = await changeError
  assert.ok(error instanceof AggregateError)
  assert.deepEqual(error.errors.map(error => error.message).sort(), [
    'old registration retirement failed', 'publication observer failed',
  ])
  assert.deepEqual(ctx.get('microServices'), ['after'])
})

for (const throwingObserver of [false, true]) {
  const title = throwingObserver ? 'retires the embedded Registry after an ID observer fails'
    : 'keeps the retired embedded Registry alive through dependent cleanup'
  test(title, { timeout: 5_000 }, async t => {
    const external = await RegistryServer.listen({ host, port: 0 })
    const updates = new EventEmitter()
    const events = new EventEmitter()
    const initial = { registry: { host, port: 0, listen: true }, services: ['before'] }
    const server = await openConfig(() => initial, updates)
    const ctx = new Context()
    let release = () => {}
    const draining = new Promise(resolve => { release = () => resolve(undefined) })
    t.after(async () => {
      release()
      await ctx.fiber.dispose()
      await Promise.all([external.close(), server.close()])
    })
    await ctx.plugin(configCenter({ address: server.address, onError: error => { events.emit('reported', error) } })).await()
    await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
    const previous = ctx.registryServer
    const address = previous.address
    const closed = t.mock.method(previous, 'close')
    await ctx.plugin({
      inject: ['registryServer'],
      apply(child) {
        const selected = child.registryServer
        child.effect(() => async () => {
          events.emit('draining', selected)
          await draining
          assert.deepEqual(selected.address, address)
        })
      },
    }).await()

    const failure = new Error('ID publication observer failed')
    const diagnostic = throwingObserver ? once(events, 'reported', { signal: t.signal }) : undefined
    void diagnostic?.catch(() => {})
    if (throwingObserver) ctx.on('internal/service', (key, value) => {
      if (key === 'microServices' && value?.includes('after')) throw failure
    })
    const cleanup = once(events, 'draining', { signal: t.signal })
    void cleanup.catch(() => {})
    updates.emit('plugin', { registry: { ...external.address }, services: ['after'] })
    await until(() => ctx.get('microServices')?.includes('after'), t.signal)
    assert.equal(ctx.get('registryServer'), undefined)
    assert.deepEqual(await cleanup, [previous])
    await delay(25, undefined, { signal: t.signal })
    assert.equal(closed.mock.callCount(), 0)
    assert.deepEqual(previous.address, address)

    release()
    await until(() => closed.mock.callCount(), t.signal)
    if (diagnostic) assert.deepEqual(await diagnostic, [failure])
  })
}

test('adopts the assigned embedded Registry port and keeps its existing server and control connection', {
  timeout: 5_000,
}, async t => {
  const initial = { registry: { host, port: 0, listen: true }, services: ['before'] }
  const changes = new EventEmitter()
  const errors = new EventEmitter()
  const config = await openConfig(() => initial, changes)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await config.close()
  })
  const connected = t.mock.method(RegistryClient, 'connect')
  await ctx.plugin(configCenter({ address: config.address, onError: error => { errors.emit('reported', error) } })).await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  const server = ctx.registryServer
  const address = server.address
  const replaced = new EventEmitter()
  ctx.on('internal/service', (key, value) => {
    if (key === 'microServices' && value?.includes('after')) replaced.emit('applied')
  })

  const applied = once(replaced, 'applied', { signal: t.signal })
  const failed = once(errors, 'reported', { signal: t.signal })
  changes.emit('plugin', { registry: { ...initial.registry, port: address.port }, services: ['after'] })
  await Promise.race([applied, failed.then(([error]) => { throw error })])
  assert.equal(connected.mock.callCount(), 1)
  assert.equal(ctx.registryServer, server)
  assert.deepEqual(server.address, address)
  assert.deepEqual(await ctx.registryClient.discovery.list({ service: 'unused' }), [])
})

test('keeps the active Registry alive for dependent cleanup when configuration is withdrawn', {
  timeout: 5_000,
}, async t => {
  const initial = { registry: { host, port: 0, listen: true } }
  const config = await openConfig(() => initial)
  const ctx = new Context()
  const events = new EventEmitter()
  let release = () => {}
  const cleanup = new Promise(resolve => { release = () => resolve(undefined) })
  t.after(async () => {
    release()
    await ctx.fiber.dispose()
    await config.close()
  })
  const provider = ctx.plugin(configCenter({ address: config.address }))
  await provider.await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  const server = ctx.registryServer
  const address = server.address
  const closed = t.mock.method(server, 'close')
  await ctx.plugin({
    inject: ['registryServer'],
    apply(child) {
      const registry = child.registryServer
      child.effect(() => async () => {
        events.emit('cleanup')
        await cleanup
        assert.deepEqual(registry.address, address)
      })
    },
  }).await()

  const waiting = once(events, 'cleanup', { signal: t.signal })
  const retired = provider.dispose()
  await waiting
  await delay(25, undefined, { signal: t.signal })
  assert.equal(closed.mock.callCount(), 0)
  release()
  await retired
  assert.equal(closed.mock.callCount(), 1)
})

test('rolls back confirmed candidate registration before closing its Registry connection at stop', {
  timeout: 5_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-micro-stop-registry-'))
  const events = new EventEmitter()
  const updates = new EventEmitter()
  let acknowledge = () => {}
  const confirmation = new Promise(resolve => { acknowledge = () => resolve(undefined) })
  const current = await RegistryServer.listen({ host, port: 0 })
  const candidate = await RpcServer.listen({ host, port: 0, methods: [{
    name: registryMethods.register,
    mode: RpcMode.Unary,
    async handle({ data }) {
      const { services } = parseRegistration(decodeRegistryMessage(data))
      events.emit('register', services)
      await confirmation
      return encodeRegistryMessage({ registered: services })
    },
  }, {
    name: registryMethods.unregister,
    mode: RpcMode.Unary,
    handle({ data }) {
      const { services } = parseRegistration(decodeRegistryMessage(data))
      events.emit('unregister', services)
      return encodeRegistryMessage({ removed: services })
    },
  }] })
  const initial = { registry: { ...current.address }, controllers: { directory }, services: ['before'] }
  const config = await openConfig(() => initial, updates)
  const ctx = new Context()
  t.after(async () => {
    acknowledge()
    await ctx.fiber.dispose()
    await Promise.all([config.close(), candidate.close(), current.close()])
    await rm(directory, { recursive: true, force: true })
  })
  await ctx.plugin(configCenter({ address: config.address })).await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  await ctx.plugin(microListener, { host }).await()

  const registering = once(events, 'register', { signal: t.signal })
  /** @type {string[][]} */
  const removed = []
  events.on('unregister', services => { removed.push(services) })
  updates.emit('plugin', { ...initial, registry: candidate.address, services: ['candidate'] })
  assert.deepEqual(await registering, [['candidate']])
  const stopping = ctx.fiber.dispose()
  await delay(25, undefined, { signal: t.signal })
  acknowledge()
  await stopping
  assert.deepEqual(removed, [['candidate']])
})

test('rejects business peers on an unconfirmed address and keeps the current address on failure', {
  timeout: 5_000,
}, async t => {
  const updates = new EventEmitter()
  const events = new EventEmitter()
  let deny = () => {}
  const confirmation = new Promise(resolve => { deny = () => resolve(undefined) })
  /** @type {import('@ainess/rpc').RpcAddress | undefined} */
  let currentAddress
  const registry = await RpcServer.listen({ host, port: 0, methods: [{
    name: registryMethods.register,
    mode: RpcMode.Unary,
    async handle({ data }) {
      const { host, port, services } = parseRegistration(decodeRegistryMessage(data))
      if (currentAddress) {
        events.emit('candidate', { host, port })
        await confirmation
        throw new RpcError('INVALID_ARGUMENT', 'candidate registration denied')
      }
      currentAddress = { host, port }
      return encodeRegistryMessage({ registered: services })
    },
  }, {
    name: registryMethods.unregister,
    mode: RpcMode.Unary,
    handle({ data }) {
      const { services } = parseRegistration(decodeRegistryMessage(data))
      return encodeRegistryMessage({ removed: services })
    },
  }] })
  const config = await openConfig(() => ({ host, services: ['example'] }), updates)
  const ctx = new Context()
  const spare = await RpcServer.listen({ host, port: 0 })
  const nextPort = spare.address.port
  await spare.close()
  t.after(async () => {
    deny()
    await ctx.fiber.dispose()
    await Promise.all([config.close(), registry.close()])
  })
  await ctx.plugin(configCenter({ address: config.address, onError: error => { events.emit('rejected', error) } })).await()
  await ctx.plugin(mountRegistry, { address: registry.address }).await()
  ctx.provide('microControllers', [{ name: 'status', mode: RpcMode.Unary, handle: () => encode('active') }])
  let accepted = 0
  await ctx.plugin(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] }), {
    onPeer() { accepted++ },
  }).await()
  assert.ok(currentAddress)
  const active = await RpcPeer.connect(currentAddress)
  t.after(() => active.close())
  const verifyCurrent = async () => assert.equal(new TextDecoder().decode(await active.request('status')), 'active')
  await verifyCurrent()
  const registering = once(events, 'candidate', { signal: t.signal })
  const rejected = once(events, 'rejected', { signal: t.signal })
  updates.emit('listener', { host, port: nextPort, services: ['example'] })
  const [candidateAddress] = await registering
  await assert.rejects(async () => {
    const candidate = await RpcPeer.connect(candidateAddress)
    try {
      await candidate.request('status')
    } finally {
      await candidate.close()
    }
  }, { code: 'UNAVAILABLE' })
  assert.equal(accepted, 1)
  deny()
  assert.match(String((await rejected)[0]), /candidate registration denied/)
  await assert.rejects(RpcPeer.connect(candidateAddress), { code: 'UNAVAILABLE' })
  await verifyCurrent()
})

const localInterfaces = Object.values(networkInterfaces()).flat()
const nonLoopback = localInterfaces.find(address => address?.family === 'IPv4' && !address.internal)?.address
const embeddedAliases = [
  [host, host], ['localhost', 'localhost'], [host, 'localhost'], [host, 'localhost.'], [host, '0.0.0.0'],
  ['0.0.0.0', host], ['0.0.0.0', 'localhost'], ['', host],
]
if (nonLoopback) embeddedAliases.push(['0.0.0.0', nonLoopback])
if (localInterfaces.some(address => address?.family === 'IPv6')) {
  embeddedAliases.push(['::ffff:127.0.0.1', host], ['::1', '::'])
}
for (const [configuredHost, externalHost] of embeddedAliases) {
  test(`retains the embedded Registry when an external candidate targets ${JSON.stringify(configuredHost)} via ${externalHost}`, {
    timeout: 5_000,
  }, async t => {
    const initial = { registry: { host: configuredHost, port: 0, listen: true }, services: ['before'] }
    const changes = new EventEmitter()
    const events = new EventEmitter()
    const config = await openConfig(() => initial, changes)
    const ctx = new Context()
    t.after(async () => {
      await ctx.fiber.dispose()
      await config.close()
    })
    await ctx.plugin(configCenter({ address: config.address, onError: error => { events.emit('rejected', error) } })).await()
    await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
    const server = ctx.registryServer
    const { port } = server.address
    ctx.on('internal/service', (key, value) => {
      if (key === 'microServices' && value?.includes('unreachable')) events.emit('published')
    })

    const rejected = once(events, 'rejected', { signal: t.signal })
    const published = once(events, 'published', { signal: t.signal })
    changes.emit('plugin', { registry: { host: externalHost, port, listen: false }, services: ['unreachable'] })
    const [error] = await Promise.race([rejected, published.then(() => assert.fail('Published a Registry about to close'))])
    assert.match(String(error), /external Registry.*embedded Registry/)
    assert.equal(ctx.registryServer, server)
    assert.deepEqual(ctx.microServices, ['before'])
    assert.deepEqual(await ctx.registryClient.discovery.list({ service: 'unused' }), [])
  })
}

test('can replace an IPv4 wildcard Registry with an external IPv6 Registry on the same port', {
  timeout: 5_000,
}, async t => {
  const initial = { registry: { host: '0.0.0.0', port: 0, listen: true }, services: ['before'] }
  const changes = new EventEmitter()
  const events = new EventEmitter()
  const config = await openConfig(() => initial, changes)
  const ctx = new Context()
  /** @type {RegistryServer | undefined} */
  let external
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([config.close(), external?.close()])
  })
  await ctx.plugin(configCenter({ address: config.address, onError: error => { events.emit('error', error) } })).await()
  await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
  const previous = ctx.registryServer
  try {
    external = await RegistryServer.listen({ host: '::1', port: previous.address.port })
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error)
    if (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL') throw error
    t.skip('IPv6 loopback is unavailable')
    return
  }
  const closed = t.mock.method(previous, 'close')
  ctx.on('internal/service', (key, value) => {
    if (key === 'microServices' && value?.includes('after')) events.emit('applied')
  })
  const applied = once(events, 'applied', { signal: t.signal })
  changes.emit('plugin', { registry: { ...external.address }, services: ['after'] })
  await applied
  await until(() => closed.mock.callCount() === 1, t.signal)
  assert.deepEqual(await ctx.registryClient.discovery.list({ service: 'unused' }), [])
})

for (const listen of [false, true]) {
  test(`replaces a closed embedded Registry with a ${listen ? 'new embedded' : 'separate'} Registry`, {
    timeout: 5_000,
  }, async t => {
    const initial = { registry: { host, port: 0, listen: true }, services: ['before'] }
    const updates = new EventEmitter()
    const errors = new EventEmitter()
    const config = await openConfig(() => initial, updates)
    const ctx = new Context()
    /** @type {RegistryServer | undefined} */
    let external
    t.after(async () => {
      await ctx.fiber.dispose()
      await Promise.all([config.close(), external?.close()])
    })
    await ctx.plugin(configCenter({ address: config.address, onError: error => { errors.emit('reported', error) } })).await()
    await ctx.plugin(microFromConfig({ namespace: 'micro', paths: [['plugin']] })).await()
    const previous = ctx.registryServer
    const address = previous.address
    await previous.close()
    assert.throws(() => previous.address, { code: 'UNAVAILABLE' })
    if (!listen) external = await RegistryServer.listen(address)

    const failed = once(errors, 'reported', { signal: t.signal })
    updates.emit('plugin', { registry: { ...address, listen }, services: ['after'] })
    await Promise.race([
      until(() => ctx.get('microServices')?.includes('after'), t.signal),
      failed.then(([error]) => { throw error }),
    ])
    if (listen) {
      assert.notEqual(ctx.registryServer, previous)
      assert.deepEqual(ctx.registryServer.address, address)
    } else {
      assert.equal(ctx.get('registryServer'), undefined)
    }
    assert.deepEqual(await ctx.registryClient.discovery.list({ service: 'unused' }), [])
  })
}
