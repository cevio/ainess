import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readConfigValue, watchConfig } from '@ainess/config-center-client'
import { configMessageFrames, configWatchMethod, encodeConfigMessage } from '@ainess/config-center-client/protocol'
import { ConfigCenterServer } from '@ainess/config-center-server'
import { defineApp, use } from '@ainess/framework'
import { micro, microListener } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { RpcMode, RpcServer } from '@ainess/rpc'
import { Context } from '@deepseek-ai/cordis'

const local = { host: '127.0.0.1', port: 0 }

/** @param {import('@ainess/config-center-client/protocol').ConfigSnapshot} snapshot */
function parseBilling(snapshot) {
  const port = readConfigValue(snapshot, 'billing', ['rpc', 'port'])
  if (typeof port !== 'number') throw new TypeError('Expected billing.rpc.port')
  const qps = readConfigValue(snapshot, 'shared', ['limits', 'qps'])
  return { port, qps }
}

const subscriptions = [
  { namespace: 'billing', paths: [['rpc', 'port']] },
  { namespace: 'shared', paths: [['limits', 'qps']] },
]

test('identical configuration views share one watch and release it with the last view', { timeout: 5_000 }, async (t) => {
  let connections = 0
  let watches = 0
  const events = new EventEmitter()
  const server = await RpcServer.listen({
    ...local,
    onPeer() { connections++ },
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        watches++
        const aborted = signal.aborted ? undefined : once(signal, 'abort')
        yield* configMessageFrames(encodeConfigMessage({
          type: 'snapshot', epoch: 'shared', revision: 1,
          configs: [{ namespace: 'common', values: [{ path: ['limit'], value: 42 }] }],
        }))
        await aborted
        events.emit('ended')
      },
    }],
  })
  const ctx = new Context()
  try {
    const sharedOptions = {
      address: server.address,
      subscriptions: [{ namespace: 'common', paths: [['limit']] }],
    }
    const first = ctx.plugin(watchConfig('first', {
      ...sharedOptions, parse: snapshot => readConfigValue(snapshot, 'common', ['limit']),
    }))
    const second = ctx.plugin(watchConfig('second', {
      ...sharedOptions, parse: snapshot => String(readConfigValue(snapshot, 'common', ['limit'])),
    }))
    await Promise.all([first.await(), second.await()])
    assert.equal(connections, 1)
    assert.equal(watches, 1)
    assert.equal(ctx.get('first')?.latest(), 42)
    assert.equal(ctx.get('second')?.latest(), '42')

    const invalid = ctx.plugin(watchConfig('invalid', {
      ...sharedOptions,
      parse() { throw new TypeError('Expected a different format') },
    }))
    await assert.rejects(invalid.await(), /Invalid initial configuration snapshot/)
    assert.equal(connections, 1)
    assert.equal(ctx.get('second')?.latest(), '42')

    await first.dispose()
    assert.equal(ctx.get('second')?.latest(), '42')
    assert.equal(watches, 1)
    const ended = once(events, 'ended', { signal: t.signal })
    await second.dispose()
    await ended
  } finally {
    await ctx.fiber.dispose()
    await server.close()
  }
})

test('a view comparison error leaves other views on the same watch', { timeout: 5_000 }, async t => {
  const events = new EventEmitter()
  const failure = new Error('Could not evaluate this view’s lazy property')
  let watches = 0
  const server = await RpcServer.listen({
    ...local,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        watches++
        const cancelled = once(signal, 'abort')
        const publish = once(events, 'publish')
        yield* configMessageFrames(encodeConfigMessage({
          type: 'snapshot', epoch: 'shared', revision: 1,
          configs: [{ namespace: 'common', values: [{ path: ['limit'], value: 42 }] }],
        }))
        await Promise.race([publish, cancelled])
        if (signal.aborted) return
        yield* configMessageFrames(encodeConfigMessage({
          type: 'delta', epoch: 'shared', revision: 2, namespace: 'common',
          changes: [{ op: 'set', path: ['limit'], value: 43 }],
        }))
        await cancelled
      },
    }],
  })
  const ctx = new Context()
  const firstError = t.mock.fn()
  const secondError = t.mock.fn()
  try {
    const options = { address: server.address, subscriptions: [{ namespace: 'common', paths: [['limit']] }] }
    await ctx.plugin(watchConfig('lazyView', {
      ...options,
      parse: () => ({ get value() { throw failure } }),
      onError: firstError,
    })).await()
    await ctx.plugin(watchConfig('limitView', {
      ...options,
      parse: snapshot => readConfigValue(snapshot, 'common', ['limit']),
      onError: secondError,
    })).await()
    const first = ctx.get('lazyView')
    const second = ctx.get('limitView')
    const updated = once(events, 'updated', { signal: AbortSignal.timeout(1_000) })
    second.onChange(/** @param {unknown} value */ value => { events.emit('updated', value) })
    events.emit('publish')
    assert.deepEqual(await updated, [43])
    assert.equal(second.latest(), 43)
    assert.equal(first.latest(), first.initial)
    assert.equal(firstError.mock.callCount(), 1)
    assert.deepEqual(firstError.mock.calls[0].arguments, [failure])
    assert.equal(secondError.mock.callCount(), 0)
    assert.equal(watches, 1)
  } finally {
    await ctx.fiber.dispose()
    await server.close()
  }
})

test('starts and registers Micro only after the initial configuration is available', { timeout: 5000 }, async (t) => {
  const events = new EventEmitter()
  const opened = once(events, 'watch')
  const connected = once(events, 'registry')
  const release = once(events, 'release')
  const registry = await RegistryServer.listen(local)
  const inspector = await RegistryClient.connect(registry.address, { signal: t.signal })
  const config = await RpcServer.listen({
    ...local,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        events.emit('watch')
        const cancelled = once(signal, 'abort')
        await Promise.race([release, cancelled])
        if (signal.aborted) return
        yield* configMessageFrames(encodeConfigMessage({
          type: 'snapshot', epoch: 'test', revision: 1,
          configs: [
            { namespace: 'billing', values: [{ path: ['rpc', 'port'], value: 0 }] },
            { namespace: 'shared', values: [{ path: ['limits', 'qps'], value: 120 }] },
          ],
        }))
        await cancelled
      },
    }],
  })
  let initialized = false
  const definition = defineApp({
    startupTimeoutMs: 3000,
    plugins: {
      micro: use(micro, {
        registry: registry.address,
        services: ['billing'],
        controllers: {
          directory: new URL('./fixtures/rpc/', import.meta.url), prefix: 'billing', inject: ['billingConfig'],
        },
      }),
      marker: use({ inject: ['micro'], apply() { events.emit('registry') } }),
      configuration: use(watchConfig('billingConfig', { address: config.address, subscriptions, parse: parseBilling })),
      billing: use({
        inject: ['micro', 'billingConfig'],
        /** @param {import('@deepseek-ai/cordis').Context} ctx */
        apply(ctx) {
          assert.equal(ctx.get('billingConfig')?.initial.qps, 120)
          initialized = true
        },
      }),
    },
    entries: {
      rpc: use({
        inject: [...microListener.inject, 'billingConfig'],
        /** @param {import('@deepseek-ai/cordis').Context} ctx */
        async apply(ctx) {
          const port = ctx.get('billingConfig')?.initial.port
          assert.equal(port, 0)
          await ctx.plugin(microListener, { host: local.host, port }).await()
        },
      }),
    },
  })
  const startup = definition.start({ signal: t.signal })
  t.after(async () => {
    events.emit('release')
    await startup.then((app) => app.stop(), () => {})
    await Promise.all([inspector.close(), config.close(), registry.close()])
  })
  await Promise.race([Promise.all([opened, connected]), startup])
  assert.equal(initialized, false)
  assert.deepEqual(await inspector.discovery.list({ service: 'billing' }), [])
  events.emit('release')
  const app = await startup
  assert.equal(initialized, true)
  assert.equal((await inspector.discovery.list({ service: 'billing' })).length, 1)
  assert.deepEqual(await app.ctx.micro.request('billing', 'billing.echo', Buffer.from('hello')), Buffer.from('hello'))
})

test('rediscovers the config center after a port change and rebuilds the local view', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-watch-'))
  await writeFile(join(directory, 'billing.config.yaml'), 'rpc: { port: 4100 }\n')
  await writeFile(join(directory, 'shared.config.yaml'), 'limits: { qps: 120 }\n')
  const registry = await RegistryServer.listen(local)
  let server = await ConfigCenterServer.listen({ ...local, directory, registry: registry.address })
  const address = server.address
  const snapshots = new EventEmitter()
  const app = await defineApp({
    plugins: {
      micro: use(micro, { registry: registry.address }),
      configuration: use(watchConfig('billingConfig', {
        subscriptions,
        parse(snapshot) {
          snapshots.emit('decoded')
          return parseBilling(snapshot)
        },
      })),
    },
  }).start()
  t.after(async () => {
    await app.stop()
    await server.close()
    await registry.close()
    await rm(directory, { recursive: true, force: true })
  })
  /** @type {import('@ainess/config-center-client').WatchedConfig<ReturnType<typeof parseBilling>>} */
  const config = app.ctx.get('billingConfig')
  const original = config.initial
  const changes = new EventEmitter()
  const changed = once(changes, 'change')
  let observed = 0
  config.onChange((value) => {
    observed++
    changes.emit('change', value)
  })
  await server.close()
  const previousPort = await RpcServer.listen(address)
  t.after(() => previousPort.close())
  assert.deepEqual(config.latest(), { port: 4100, qps: 120 })
  await writeFile(join(directory, 'billing.config.yaml'), 'rpc: { port: 4200 }\n')
  await unlink(join(directory, 'shared.config.yaml'))
  server = await ConfigCenterServer.listen({ ...local, directory, registry: registry.address })
  assert.notEqual(server.address.port, address.port)
  assert.deepEqual((await changed)[0], { port: 4200, qps: undefined })
  assert.deepEqual(config.latest(), { port: 4200, qps: undefined })
  assert.deepEqual(config.initial, { port: 4100, qps: 120 })
  assert.strictEqual(config.initial, original)
  const repeated = once(snapshots, 'decoded')
  await server.close()
  server = await ConfigCenterServer.listen({ ...local, directory, registry: registry.address })
  await repeated
  assert.equal(observed, 1)
})

test('cancels the first snapshot wait when Framework startup times out', { timeout: 5000 }, async (t) => {
  const events = new EventEmitter()
  const closed = once(events, 'cancelled')
  const server = await RpcServer.listen({
    ...local,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        await once(signal, 'abort')
        events.emit('cancelled')
      },
    }],
  })
  t.after(() => server.close())
  const app = defineApp({
    startupTimeoutMs: 200,
    plugins: {
      configuration: use(watchConfig('billingConfig', {
        address: server.address, subscriptions, parse: parseBilling, initialTimeoutMs: 3000,
      })),
    },
    entries: { rpc: use(() => assert.fail('Entry ran before configuration became ready')) },
  })
  await assert.rejects(app.start(), /startup timed out/)
  await closed
})

test('cancels a pending watch when its Registry provider is withdrawn', { timeout: 6000 }, async (t) => {
  const events = new EventEmitter()
  const opened = once(events, 'opened')
  const config = await RpcServer.listen({
    ...local,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        events.emit('opened')
        await once(signal, 'abort')
        events.emit('closed')
      },
    }],
  })
  const registry = await RegistryServer.listen(local)
  const client = await RegistryClient.connect(registry.address)
  await client.discovery.register({ ...config.address, services: ['config-center'] })
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([client.close(), config.close(), registry.close()])
  })
  const provider = ctx.plugin((child) => { child.provide('registryClient', client) })
  const watch = ctx.plugin(watchConfig('billingConfig', {
    subscriptions, parse: parseBilling, initialTimeoutMs: 5000,
  }))
  await opened
  const closed = once(events, 'closed', { signal: AbortSignal.timeout(1500) })
  await Promise.all([provider.dispose(), closed])
  await watch.await()
  assert.equal(ctx.get('billingConfig'), undefined)
})

test('cancels superseded configuration startup when its parent updates', { timeout: 6000 }, async (t) => {
  const events = new EventEmitter()
  const opened = once(events, 'opened')
  const oldConfig = await RpcServer.listen({
    ...local,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        events.emit('opened')
        await once(signal, 'abort')
        events.emit('closed')
      },
    }],
  })
  const newConfig = await RpcServer.listen({
    ...local,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        const cancelled = once(signal, 'abort')
        yield* configMessageFrames(encodeConfigMessage({
          type: 'snapshot', epoch: 'new', revision: 0,
          configs: [
            { namespace: 'billing', values: [{ path: ['rpc', 'port'], value: 4200 }] },
            { namespace: 'shared', values: [] },
          ],
        }))
        await cancelled
      },
    }],
  })
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await Promise.all([oldConfig.close(), newConfig.close()])
  })
  const parent = ctx.plugin({
    /** @param {Context} child @param {import('@ainess/rpc').RpcAddress} address */
    async apply(child, address) {
      await child.plugin(watchConfig('billingConfig', {
        address, subscriptions, parse: parseBilling, initialTimeoutMs: 5000,
      })).await()
    },
  }, oldConfig.address)
  await opened
  const closed = once(events, 'closed', { signal: AbortSignal.timeout(1500) })
  await Promise.all([parent.update(newConfig.address, true), closed])
  assert.deepEqual(ctx.get('billingConfig')?.initial, { port: 4200, qps: undefined })
})

test('rejects an asynchronous parser before starting application entries', { timeout: 5000 }, async (t) => {
  const server = await RpcServer.listen({
    ...local,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle() {
        yield* configMessageFrames(encodeConfigMessage({
          type: 'snapshot', epoch: 'test', revision: 1,
          configs: [
            { namespace: 'billing', values: [{ path: ['rpc', 'port'], value: 4100 }] },
            { namespace: 'shared', values: [] },
          ],
        }))
      },
    }],
  })
  t.after(() => server.close())
  let started = false
  const app = defineApp({
    plugins: {
      configuration: use(watchConfig('billingConfig', {
        address: server.address,
        subscriptions,
        async parse(snapshot) { return parseBilling(snapshot) },
        onError: () => {},
      })),
    },
    entries: { rpc: use(() => { started = true }) },
  })
  await assert.rejects(app.start().then((running) => running.stop()), (error) =>
    error instanceof Error && error.cause instanceof Error && error.cause.cause instanceof TypeError
    && /synchronously/.test(error.cause.cause.message))
  assert.equal(started, false)
})

test('continues watching after a configuration error observer rejects', { timeout: 5000 }, async (t) => {
  const events = new EventEmitter()
  const sendUpdate = once(events, 'send')
  const server = await RpcServer.listen({
    ...local,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        const cancelled = once(signal, 'abort')
        yield* configMessageFrames(encodeConfigMessage({
          type: 'snapshot', epoch: 'test', revision: 1,
          configs: [
            { namespace: 'billing', values: [{ path: ['rpc', 'port'], value: 4100 }] },
            { namespace: 'shared', values: [] },
          ],
        }))
        await Promise.race([sendUpdate, cancelled])
        if (signal.aborted) return
        for (const { revision, value } of [{ revision: 2, value: 'bad' }, { revision: 3, value: 4200 }]) {
          yield* configMessageFrames(encodeConfigMessage({
            type: 'delta', epoch: 'test', revision, namespace: 'billing',
            changes: [{ op: 'set', path: ['rpc', 'port'], value }],
          }))
        }
        await cancelled
      },
    }],
  })
  t.after(() => server.close())
  const app = await defineApp({
    plugins: {
      configuration: use(watchConfig('billingConfig', {
        address: server.address,
        subscriptions,
        parse: parseBilling,
        async onError(error) {
          events.emit('diagnosed', error)
          throw new Error('Diagnostic sink unavailable')
        },
      })),
    },
  }).start()
  t.after(() => app.stop())
  /** @type {import('@ainess/config-center-client').WatchedConfig<ReturnType<typeof parseBilling>>} */
  const config = app.ctx.get('billingConfig')
  const diagnosed = once(events, 'diagnosed')
  const changed = once(events, 'changed')
  config.onChange((value) => { events.emit('changed', value) })
  events.emit('send')
  assert.match((await diagnosed)[0].message, /Expected billing.rpc.port/)
  assert.deepEqual((await changed)[0], { port: 4200, qps: undefined })
  assert.equal(config.initial.port, 4100)
})
