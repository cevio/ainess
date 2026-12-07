import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import { createServer } from 'node:net'
import test from 'node:test'
import { configCenter, readConfigValue, subscribeConfig, watchConfig } from '@ainess/config-center-client'
import { configMessageFrames, configWatchMethod, encodeConfigMessage } from '@ainess/config-center-client/protocol'
import { registry } from '@ainess/registry-client'
import { RpcCallIdsExhaustedError, RpcError, RpcMode, RpcServer } from '@ainess/rpc'
import { Context } from '@deepseek-ai/cordis'
import {
  decodeRegistryMessage, encodeRegistryMessage, parsePickQuery, registryMethods,
} from '../../registry-shared/dist/index.js'
import { MessageModem } from '../../rpc/dist/modem.js'
import { encodeHeader, encodeHello, FrameType, MAX_CALL_ID } from '../../rpc/dist/wire.js'

const namespace = 'example'
const path = ['count']
const subscriptions = [{ namespace, paths: [path] }]

test('explicit null configuration view intervals are rejected', () => {
  for (const option of ['initialTimeoutMs', 'idleTimeoutMs']) {
    const invalid = JSON.parse('null')
    assert.throws(() => watchConfig('count', {
      subscriptions, parse: readCount, [option]: invalid,
    }), { name: 'RangeError' })
  }
})

test('a supplied invalid address is rejected before choosing a watch source', () => {
  for (const address of [null, false, '', 0]) {
    assert.throws(() => watchConfig('count', {
      subscriptions, parse: readCount, address: JSON.parse(JSON.stringify(address)),
    }), { name: 'TypeError', message: /RPC address/ })
  }
})

test('a configuration parser option is captured and validated once', async t => {
  const { app, options } = await startWatch(t)
  let reads = 0
  await app.plugin(watchConfig('count', {
    ...options,
    get parse() {
      reads++
      assert.equal(reads, 1)
      return readCount
    },
  })).await()
  assert.equal(app.get('count').initial, 1)
})

test('a configuration watch stops after receiving an incompatible HELLO', { timeout: 5_000 }, async t => {
  const body = Buffer.concat([encodeHello(), Buffer.alloc(4)])
  const legacy = { type: FrameType.Hello, id: 0, flags: 0, body }
  let connections = 0
  const listener = createServer(socket => {
    connections++
    socket.on('error', () => {})
    socket.resume()
    socket.write(Buffer.concat([encodeHeader(legacy), body]))
  })
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await new Promise(resolve => listener.close(() => resolve(undefined)))
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  const fiber = ctx.plugin(watchConfig('count', {
    address: { host: address.address, port: address.port }, subscriptions,
    parse: readCount, initialTimeoutMs: 800, onError() {},
  }))
  await assert.rejects(fiber.await(), { code: 'INVALID_ARGUMENT', message: 'Incompatible RPC HELLO' })
  assert.equal(connections, 1)
})

/** @param {import('@ainess/config-center-client').ConfigSnapshot} snapshot */
const readCount = (snapshot) => Number(readConfigValue(snapshot, namespace, path))

/** @param {import('node:test').TestContext} t */
async function startWatch(t) {
  const updates = new EventEmitter()
  const server = await RpcServer.listen({
    host: '127.0.0.1', port: 0,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        const next = once(updates, 'publish')
        const cancelled = once(signal, 'abort')
        yield* configMessageFrames(encodeConfigMessage({
          type: 'snapshot', epoch: 'config', revision: 1,
          configs: [{ namespace, values: [{ path, value: 1 }] }],
        }))
        await Promise.race([next, cancelled])
        if (!signal.aborted) {
          yield* configMessageFrames(encodeConfigMessage({
            type: 'delta', epoch: 'config', revision: 2, namespace,
            changes: [{ op: 'set', path, value: 2 }],
          }))
          await cancelled
        }
      },
    }],
  })
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
  })
  return {
    app,
    options: { address: server.address, subscriptions },
    publish: () => updates.emit('publish'),
  }
}

test('applies the latest candidate after setup and cleans a registration on setup failure', {
  timeout: 5_000,
}, async t => {
  const { app, options, publish } = await startWatch(t)
  await app.plugin(configCenter({ address: options.address })).await()
  const events = new EventEmitter()
  const initialized = once(events, 'initializing', { signal: t.signal })
  const parsed = once(events, 'updated', { signal: t.signal })
  const applied = once(events, 'applied', { signal: t.signal })
  const release = once(events, 'release')
  const disposed = t.mock.fn()
  const configured = subscribeConfig({
    subscriptions,
    parse(snapshot) {
      const count = readCount(snapshot)
      if (count === 2) events.emit('updated')
      return count
    },
    async setup(_ctx, { config, onApplyConfig }) {
      onApplyConfig({
        current: config.initial,
        applyConfig(next, { current }) { events.emit('applied', [current, next]) },
        dispose() { disposed() },
      })
      events.emit('initializing')
      await release
      return {}
    },
  })
  const fiber = app.plugin({
    inject: [...configured.inject],
    /** @param {Context} ctx */
    async apply(ctx) {
      const owner = { effect: ctx.effect.bind(ctx), logger: ctx.logger, configCenter: ctx.configCenter }
      await configured.setup(owner, { signal: t.signal })
    },
  })
  const starting = fiber.await()
  try {
    await Promise.race([initialized, starting])
    publish()
    await parsed
    assert.equal(events.listenerCount('applied'), 1)
  } finally {
    events.emit('release')
    // Observe outstanding barriers if startup fails before they can be reached.
    void parsed.catch(() => {})
    void applied.catch(() => {})
  }
  await starting
  assert.deepEqual(await applied, [[1, 2]])
  await fiber.dispose()
  assert.equal(disposed.mock.callCount(), 1)

  const failure = new Error('Service initialization failed')
  const failed = subscribeConfig({
    subscriptions,
    parse: readCount,
    setup(_ctx, { config, onApplyConfig }) {
      onApplyConfig({ current: config.initial, applyConfig: () => assert.fail(), dispose() { disposed() } })
      throw failure
    },
  })
  const rejected = app.plugin({
    inject: [...failed.inject],
    /** @param {Context} ctx */
    async apply(ctx) { await failed.setup(ctx, { signal: t.signal }) },
  })
  await assert.rejects(rejected.await(), error => error === failure)
  assert.equal(disposed.mock.callCount(), 2)
})

test('an already rejected initial parser remains visible when its view starts unloading', { timeout: 5_000 }, async t => {
  const { app, options } = await startWatch(t)
  const owner = await app.plugin(() => {}).await()
  const rejection = new TypeError('The application rejected this configuration')
  /** @type {ReturnType<import('@deepseek-ai/cordis').Fiber['dispose']> | undefined} */
  let unloading
  const view = watchConfig('count', {
    ...options,
    parse() {
      queueMicrotask(() => { unloading = owner.dispose() })
      throw rejection
    },
  })
  try {
    await assert.rejects(view.apply(owner.ctx, undefined), error => error instanceof TypeError && error.cause === rejection)
    assert.equal(app.get('count'), undefined)
  } finally {
    await unloading
  }
})

test('checks independent initial deadlines before and after parsing on a shared watch', { timeout: 5_000 }, async t => {
  const { app, options, publish } = await startWatch(t)
  let now = 1_000
  t.mock.method(performance, 'now', () => now)
  const valid = app.plugin(watchConfig('valid', { ...options, initialTimeoutMs: 5_000, parse(snapshot) {
    const count = readCount(snapshot)
    if (count === 1) now += 1_000
    return count
  } }))
  const shortParser = t.mock.fn(readCount)
  const short = app.plugin(watchConfig('short', { ...options, initialTimeoutMs: 1_000, parse: shortParser }))
  const slowParser = t.mock.fn((/** @type {import('@ainess/config-center-client').ConfigSnapshot} */ snapshot) => {
    now += 500
    return readCount(snapshot)
  })
  const slow = app.plugin(watchConfig('slow', { ...options, initialTimeoutMs: 1_500, parse: slowParser }))
  const [, beforeParse, afterParse] = await Promise.allSettled([valid.await(), short.await(), slow.await()])
  assert.deepEqual([beforeParse.status, afterParse.status], ['rejected', 'rejected'])
  assert.equal(shortParser.mock.callCount(), 0)
  assert.equal(slowParser.mock.callCount(), 1)
  for (const result of [beforeParse, afterParse]) {
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason.code, 'DEADLINE_EXCEEDED')
  }
  assert.equal(app.get('short'), undefined)
  assert.equal(app.get('slow'), undefined)

  /** @type {import('@ainess/config-center-client').WatchedConfig<number>} */
  const view = app.get('valid')
  assert.equal(view.initial, 1)
  const events = new EventEmitter()
  view.onChange(value => { events.emit('changed', value) })
  const changed = once(events, 'changed', { signal: t.signal })
  publish()
  assert.deepEqual(await changed, [2])
})

test('a timed-out parser on a replayed snapshot detaches from the shared watch', { timeout: 5_000 }, async t => {
  const { app, options, publish } = await startWatch(t)
  await app.plugin(watchConfig('valid', { ...options, parse: readCount })).await()
  let now = 1_000
  t.mock.method(performance, 'now', () => now)
  const parse = t.mock.fn((/** @type {import('@ainess/config-center-client').ConfigSnapshot} */ snapshot) => {
    now += 1_000
    return readCount(snapshot)
  })
  const expired = app.plugin(watchConfig('expired', { ...options, initialTimeoutMs: 1_000, parse }))
  await assert.rejects(expired.await(), { code: 'DEADLINE_EXCEEDED' })
  await expired.dispose()
  assert.equal(app.get('expired'), undefined)
  /** @type {import('@ainess/config-center-client').WatchedConfig<number>} */
  const valid = app.get('valid')
  const events = new EventEmitter()
  valid.onChange(value => { events.emit('changed', value) })
  const changed = once(events, 'changed', { signal: t.signal })
  publish()
  assert.deepEqual(await changed, [2])
  assert.equal(parse.mock.callCount(), 1)
})

test('keeps projection order after a path reappears and the watch reconnects', { timeout: 5_000 }, async (t) => {
  const events = new EventEmitter()
  let watches = 0
  const server = await RpcServer.listen({
    host: '127.0.0.1', port: 0,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        const resume = ++watches > 1
        const updates = on(events, 'publish', { signal })
        const settings = { namespace, values: [{ path: ['first'], value: 1 }, { path: ['second'], value: 2 }] }
        const shared = { namespace: 'shared', values: [{ path: ['limit'], value: 10 }] }
        try {
          yield* configMessageFrames(encodeConfigMessage({
            type: 'snapshot', epoch: resume ? 'second' : 'first', revision: 1,
            configs: resume ? [settings, shared] : [shared, { ...settings, values: settings.values.toReversed() }],
          }))
          for await (const [message] of updates) {
            if (!message) return
            yield* configMessageFrames(encodeConfigMessage(message))
          }
        } catch (error) {
          if (!signal.aborted) throw error
        } finally {
          await updates.return?.()
        }
      },
    }],
  })
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
  })
  await app.plugin(watchConfig('order', {
    address: server.address,
    subscriptions: [{ namespace, paths: [['first'], ['second']] }, { namespace: 'shared', paths: [['limit']] }],
    parse(snapshot) {
      events.emit('parsed', snapshot.epoch)
      return new Map(snapshot.configs.map(config => [config.namespace,
        new Map(config.values.map(entry => [entry.path[0], entry.value])),
      ]))
    },
    onError() {},
  })).await()
  /** @type {import('@ainess/config-center-client').WatchedConfig<Map<string, Map<string, unknown>>>} */
  const view = app.get('order')
  /** @param {ReadonlyMap<string, Map<string, unknown>>} value */
  const entries = (value) => Array.from(value, ([name, fields]) => [name, [...fields]])
  const initial = entries(view.initial)
  const updates = /** @type {ReturnType<typeof entries>[]} */ ([])
  view.onChange(value => { updates.push(entries(value)) })

  for (const [index, change] of [
    { op: 'delete', path: ['first'] },
    { op: 'set', path: ['first'], value: 1 },
  ].entries()) {
    const parsed = once(events, 'parsed', { signal: t.signal })
    events.emit('publish', { type: 'delta', epoch: 'first', revision: index + 2, namespace, changes: [change] })
    assert.deepEqual(await parsed, ['first'])
  }
  const reconnected = once(events, 'parsed', { signal: t.signal })
  events.emit('publish', null)
  assert.deepEqual(await reconnected, ['second'])
  const shared = ['shared', [['limit', 10]]]
  const full = [[namespace, [['first', 1], ['second', 2]]], shared]
  assert.deepEqual({ initial, updates, latest: entries(view.latest()) }, {
    initial: full,
    updates: [[[namespace, [['second', 2]]], shared], full],
    latest: full,
  })
})

test('waits for Registry call ID rotation when starting a configuration view', { timeout: 5_000 }, async (t) => {
  const { app, options } = await startWatch(t)
  const events = new EventEmitter()
  let resume = () => {}
  const releasing = new Promise(resolve => { resume = () => resolve(undefined) })
  const server = await RpcServer.listen({ host: '127.0.0.1', port: 0, methods: [{
    name: registryMethods.pick,
    mode: RpcMode.Unary,
    async handle({ data }) {
      if (parsePickQuery(decodeRegistryMessage(data)).service === 'held') {
        events.emit('holding')
        await releasing
        return encodeRegistryMessage(null)
      }
      return encodeRegistryMessage(options.address)
    },
  }] })
  t.after(() => server.close())
  await app.plugin(registry, { address: server.address }).await()
  const control = app.registryClient
  const holding = once(events, 'holding', { signal: t.signal })
  const held = control.discovery.pick({ service: 'held' })
  try {
    await Promise.race([holding, held])
    const nextCallId = Object.getOwnPropertyDescriptor(MessageModem.prototype, 'nextCallId')?.get
    assert.ok(nextCallId)
    const exhaust = t.mock.getter(MessageModem.prototype, 'nextCallId', /** @this {MessageModem} */ function () {
      const next = nextCallId.call(this)
      return next === 3 ? MAX_CALL_ID : next
    })
    try {
      assert.deepEqual(await control.discovery.pick({ service: 'configured' }), options.address)
    } finally {
      exhaust.mock.restore()
    }

    const reported = once(events, 'reported', { signal: t.signal })
    const started = app.plugin(watchConfig('count', {
      subscriptions,
      parse: readCount,
      initialTimeoutMs: 3_000,
      onError: (error) => { events.emit('reported', error) },
    })).await()
    await Promise.race([reported, started])
    const [error] = await reported
    assert.ok(error instanceof RpcCallIdsExhaustedError)
    resume()
    assert.equal(await held, null)
    await started
    assert.equal(app.get('count').initial, 1)
  } finally {
    resume()
  }
})

test('fails the first snapshot immediately when Registry sends a remote resource rejection', {
  timeout: 5_000,
}, async (t) => {
  const pick = t.mock.fn(() => { throw new RpcError('RESOURCE_EXHAUSTED', 'Registry capacity reached') })
  const server = await RpcServer.listen({ host: '127.0.0.1', port: 0, methods: [{
    name: registryMethods.pick,
    mode: RpcMode.Unary,
    handle: pick,
  }] })
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
  })
  await app.plugin(registry, { address: server.address }).await()
  await assert.rejects(app.plugin(watchConfig('count', { subscriptions, parse: readCount })).await(), {
    code: 'RESOURCE_EXHAUSTED', message: 'Registry capacity reached',
  })
  assert.equal(pick.mock.callCount(), 1)
})

for (const cancelled of [0, 1, 2]) {
  test(`notifies the same callback once while any registration remains (${cancelled} cancelled)`, {
    timeout: 5_000,
  }, async (t) => {
    const { app, options, publish } = await startWatch(t)
    const fiber = app.plugin(watchConfig('count', { ...options, parse: readCount }))
    await fiber.await()
    /** @type {import('@ainess/config-center-client').WatchedConfig<number>} */
    const view = app.get('count')
    const listener = t.mock.fn()
    const cancelFirst = view.onChange(listener)
    const cancelSecond = view.onChange(listener)
    if (cancelled > 0) {
      cancelFirst()
      cancelFirst()
    }
    if (cancelled > 1) cancelSecond()

    const events = new EventEmitter()
    view.onChange(value => { events.emit('changed', value) })
    const changed = once(events, 'changed', { signal: t.signal })
    publish()
    assert.deepEqual(await changed, [2])
    assert.equal(listener.mock.callCount(), cancelled === 2 ? 0 : 1)

    await fiber.dispose()
    cancelFirst()
    cancelSecond()
    assert.throws(() => view.onChange(listener), { name: 'AbortError' })
  })
}

test('owns parsed plain values before exposing an immutable startup snapshot', { timeout: 5_000 }, async (t) => {
  const { app, options, publish } = await startWatch(t)
  const inputs = /** @type {{ nested: { count: number } }[]} */ ([])
  await app.plugin(watchConfig('boxed', {
    ...options,
    parse(snapshot) {
      const value = { nested: { count: readCount(snapshot) } }
      inputs.push(value)
      return value
    },
  })).await()
  /** @type {import('@ainess/config-center-client').WatchedConfig<{ nested: { count: number } }>} */
  const config = app.get('boxed')
  const initial = config.initial
  assert.throws(() => { config.latest().nested.count = 2 }, TypeError)
  inputs[0].nested.count = 2
  assert.equal(initial.nested.count, 1)

  const events = new EventEmitter()
  config.onChange(value => { events.emit('changed', value) })
  const changed = once(events, 'changed', { signal: t.signal })
  publish()
  assert.deepEqual(await changed, [{ nested: { count: 2 } }])
  assert.equal(config.initial, initial)
  assert.equal(config.initial.nested.count, 1)
  assert.equal(config.latest().nested.count, 2)
})

for (const change of [false, true]) {
  test(`a non-enumerable data property ${change ? 'updates' : 'can be rebuilt without notifying'}`, {
    timeout: 5_000,
  }, async (t) => {
    const { app, options, publish } = await startWatch(t)
    const events = new EventEmitter()
    const metadata = Symbol('metadata')
    await app.plugin(watchConfig('boxed', { ...options, parse(snapshot) {
      const count = readCount(snapshot)
      const nested = Object.defineProperty({}, metadata, { value: { count: change ? count : 1 } })
      if (count === 2) events.emit('parsed')
      return { nested }
    } })).await()

    /** @type {import('@ainess/config-center-client').WatchedConfig<{ nested: object }>} */
    const config = app.get('boxed')
    /** @type {{ nested: object }[]} */
    const updates = []
    config.onChange(value => { updates.push(value) })
    const parsed = once(events, 'parsed', { signal: t.signal })
    publish()
    await parsed

    const { nested } = config.latest()
    assert.deepEqual(Object.getOwnPropertyDescriptor(nested, metadata)?.value, { count: change ? 2 : 1 })
    assert.deepEqual(Object.getOwnPropertyDescriptor(config.initial.nested, metadata)?.value, { count: 1 })
    assert.equal(updates.length, change ? 1 : 0)
    assert.deepEqual(Reflect.ownKeys(nested), [metadata])
    assert.equal(Object.getOwnPropertyDescriptor(nested, metadata)?.enumerable, false)
  })
}

test('readers and listeners receive isolated snapshots of mutable parsed types', { timeout: 5_000 }, async (t) => {
  const { app, options, publish } = await startWatch(t)
  class TaggedBuffer extends Buffer {
    get label() { return 'custom' }
  }
  const tagged = /** @type {TaggedBuffer} */ (Object.setPrototypeOf(Buffer.from([7]), TaggedBuffer.prototype))

  /** @param {import('@ainess/config-center-client').ConfigSnapshot} snapshot */
  const parse = (snapshot) => {
    const count = readCount(snapshot)
    const bytes = Uint8Array.of(count)
    return { bytes, view: new DataView(bytes.buffer), date: new Date(count), map: new Map([['data', bytes]]), tagged }
  }
  await app.plugin(watchConfig('formats', { ...options, parse })).await()
  /** @type {import('@ainess/config-center-client').WatchedConfig<ReturnType<typeof parse>>} */
  const view = app.get('formats')

  /** @param {Readonly<ReturnType<typeof parse>>} value */
  const overwrite = value => {
    value.bytes[0] = 99
    assert.equal(value.view.getUint8(0), 99)
    value.date.setTime(99)
    value.map.clear()
  }
  overwrite(view.initial)
  overwrite(view.latest())
  assert.equal(view.initial.date.valueOf(), 1)
  assert.deepEqual(view.latest().bytes, Uint8Array.of(1))

  const events = new EventEmitter()
  view.onChange(overwrite)
  view.onChange(value => { events.emit('changed', value) })
  const changed = once(events, 'changed', { signal: t.signal })
  publish()
  const [delivered] = /** @type {[ReturnType<typeof parse>]} */ (await changed)
  assert.deepEqual(delivered.bytes, Uint8Array.of(2))
  assert.equal(delivered.view.buffer, delivered.bytes.buffer)
  assert.equal(delivered.view.getUint8(0), 2)
  assert.ok(delivered.date instanceof Date)
  assert.equal(delivered.date.valueOf(), 2)
  assert.ok(delivered.map instanceof Map)
  assert.equal(delivered.map.get('data'), delivered.bytes)
  assert.equal(delivered.tagged, tagged)
  assert.equal(delivered.tagged.label, 'custom')
  assert.deepEqual(view.latest().bytes, Uint8Array.of(2))
})

for (const changesDate of [false, true]) {
  test(`a parsed invalid Date ${changesDate ? 'can change to the epoch' : 'can be rebuilt without notifying'}`, {
    timeout: 5_000,
  }, async (t) => {
    const { app, options, publish } = await startWatch(t)
    const events = new EventEmitter()
    await app.plugin(watchConfig('dates', { ...options, parse(snapshot) {
      const count = readCount(snapshot)
      if (count === 2) events.emit('parsed')
      return new Date(count === 2 && changesDate ? 0 : NaN)
    } })).await()

    /** @type {import('@ainess/config-center-client').WatchedConfig<Date>} */
    const config = app.get('dates')
    let updates = 0
    config.onChange(() => { updates++ })
    const parsed = once(events, 'parsed', { signal: t.signal })
    publish()
    await parsed

    assert.equal(config.initial.getTime(), NaN)
    assert.equal(config.latest().getTime(), changesDate ? 0 : NaN)
    assert.equal(updates, changesDate ? 1 : 0)
  })
}

test('an accessor alias of an owned invalid Date can be rebuilt without notifying', { timeout: 5_000 }, async (t) => {
  const { app, options, publish } = await startWatch(t)
  const events = new EventEmitter()
  /** @type {number[]} */
  const seenSymbols = []
  await app.plugin(watchConfig('dates', { ...options, parse(snapshot) {
    const value = {
      date: new Date(NaN),
      get alias() {
        seenSymbols.push(Object.getOwnPropertySymbols(this.date).length)
        return this.date
      },
    }
    if (readCount(snapshot) === 2) events.emit('parsed')
    return value
  } })).await()
  /** @type {import('@ainess/config-center-client').WatchedConfig<{ date: Date, alias: Date }>} */
  const config = app.get('dates')
  let changes = 0
  config.onChange(() => { changes++ })
  assert.deepEqual(seenSymbols, [])

  const parsed = once(events, 'parsed', { signal: t.signal })
  publish()
  await parsed

  assert.equal(changes, 0)
  assert.deepEqual(seenSymbols, [0, 0])
  const latest = config.latest()
  assert.equal(latest.alias, latest.date)
  assert.equal(latest.date.getTime(), NaN)
})

test('compares snapshot accessors with a callable that has no inherited call method', { timeout: 5_000 }, async t => {
  const { app, options, publish } = await startWatch(t)
  const events = new EventEmitter()
  await app.plugin(watchConfig('data', {
    ...options,
    parse(snapshot) {
      const count = readCount(snapshot)
      const value = { fields: new Map([['unchanged', 7]]) }
      const getter = () => count
      Object.setPrototypeOf(getter, null)
      Reflect.defineProperty(value, 'alias', { get: getter, enumerable: true })
      if (count === 2) events.emit('parsed')
      return value
    },
  })).await()
  /** @type {import('@ainess/config-center-client').WatchedConfig<{ alias: number }>} */
  const view = app.get('data')
  /** @type {number[]} */
  const updates = []
  view.onChange(value => { updates.push(value.alias) })
  const parsed = once(events, 'parsed', { signal: t.signal })
  publish()
  await parsed
  assert.equal(view.latest().alias, 2)
  assert.deepEqual(updates, [2])
})

test('accepts a nonempty typed array as the parsed snapshot itself', { timeout: 5_000 }, async (t) => {
  const { app, options } = await startWatch(t)
  await app.plugin(watchConfig('binary', {
    ...options, parse: snapshot => Uint8Array.of(readCount(snapshot)),
  })).await()
  /** @type {import('@ainess/config-center-client').WatchedConfig<Uint8Array>} */
  const view = app.get('binary')
  const bytes = view.initial
  bytes.fill(99)
  assert.deepEqual(view.initial, Uint8Array.of(1))
  assert.deepEqual(view.latest(), Uint8Array.of(1))
})

/** @type {{ name: string, view: (count: number) => ArrayBufferView, offset: number, byte: number }[]} */
const binaryUpdates = [
  { name: 'typed array offset', view: count => new Uint8Array(Uint8Array.of(5, 5).buffer, count - 1, 1),
    offset: 1, byte: 5 },
  { name: 'DataView backing byte', view: count => new DataView(Uint8Array.of(5, count).buffer, 0, 1),
    offset: 0, byte: 2 },
  { name: 'Buffer backing byte', view: count => Buffer.from(Uint8Array.of(5, count).buffer, 0, 1),
    offset: 0, byte: 2 },
]

for (const { name, view, offset, byte } of binaryUpdates) {
  test(`publishes an update to the ${name} with the same visible bytes`, { timeout: 5_000 }, async (t) => {
    const { app, options, publish } = await startWatch(t)
    const events = new EventEmitter()
    await app.plugin(watchConfig('binary', { ...options, parse(snapshot) {
      const count = readCount(snapshot)
      const result = view(count)
      if (count === 2) events.emit('parsed')
      return result
    } })).await()
    /** @type {import('@ainess/config-center-client').WatchedConfig<ArrayBufferView>} */
    const config = app.get('binary')
    /** @type {Readonly<ArrayBufferView>[]} */
    const changes = []
    config.onChange(value => { changes.push(value) })

    const parsed = once(events, 'parsed', { signal: t.signal })
    publish()
    await parsed

    assert.equal(config.latest().byteOffset, offset)
    assert.deepEqual([...new Uint8Array(config.latest().buffer)], [5, byte])
    assert.equal(changes.length, 1)
    assert.equal(changes[0].byteOffset, offset)
    assert.deepEqual([...new Uint8Array(changes[0].buffer)], [5, byte])
    assert.deepEqual(Object.getOwnPropertySymbols(changes[0]), [])
  })
}

test('suppresses an equal binary view rebuilt over a new equal buffer', { timeout: 5_000 }, async (t) => {
  const { app, options, publish } = await startWatch(t)
  const events = new EventEmitter()
  await app.plugin(watchConfig('binary', { ...options, parse(snapshot) {
    const view = new DataView(Uint8Array.of(3, 5, 7).buffer, 1, 1)
    if (readCount(snapshot) === 2) events.emit('parsed')
    return { view }
  } })).await()
  /** @type {import('@ainess/config-center-client').WatchedConfig<{ view: DataView }>} */
  const config = app.get('binary')
  let changes = 0
  config.onChange(() => { changes++ })

  const parsed = once(events, 'parsed', { signal: t.signal })
  publish()
  await parsed

  assert.equal(changes, 0)
  assert.equal(config.latest().view.getUint8(0), 5)
})

for (const sharedAt of [1, 2]) {
  test(`publishes binary views that ${sharedAt === 1 ? 'stop' : 'start'} sharing their backing buffer`, {
    timeout: 5_000,
  }, async (t) => {
    const { app, options, publish } = await startWatch(t)
    const events = new EventEmitter()
    /** @param {import('@ainess/config-center-client').ConfigSnapshot} snapshot */
    const parse = (snapshot) => {
      const count = readCount(snapshot)
      const first = Uint8Array.of(4)
      const second = count === sharedAt ? new Uint8Array(first.buffer) : Uint8Array.of(4)
      if (count === 2) events.emit('parsed')
      return { first, second }
    }
    await app.plugin(watchConfig('views', { ...options, parse })).await()
    /** @type {import('@ainess/config-center-client').WatchedConfig<ReturnType<typeof parse>>} */
    const view = app.get('views')
    /** @type {Readonly<ReturnType<typeof parse>>[]} */
    const changes = []
    view.onChange(value => { changes.push(value) })
    const parsed = once(events, 'parsed', { signal: t.signal })
    publish()
    await parsed

    const latest = view.latest()
    assert.equal(latest.first.buffer === latest.second.buffer, sharedAt === 2)
    assert.equal(changes.length, 1)
    changes[0].first[0] = 9
    assert.equal(changes[0].second[0], sharedAt === 2 ? 9 : 4)
    assert.equal(view.latest().second[0], 4)
  })
}

/** @param {boolean} shared */
function linkedRecords(shared) {
  const first = { date: new Date(1) }
  const second = shared ? first : { date: new Date(1) }
  return { first, map: new Map([['second', second]]), set: new Set([first]) }
}

test('publishes references that change inside supported records, maps, sets and dates', { timeout: 5_000 }, async (t) => {
  const { app, options, publish } = await startWatch(t)
  const events = new EventEmitter()
  /** @param {import('@ainess/config-center-client').ConfigSnapshot} snapshot */
  const parse = (snapshot) => {
    const count = readCount(snapshot)
    const result = linkedRecords(count === 2)
    if (count === 2) events.emit('parsed')
    return result
  }
  await app.plugin(watchConfig('records', { ...options, parse })).await()
  /** @type {import('@ainess/config-center-client').WatchedConfig<ReturnType<typeof parse>>} */
  const view = app.get('records')
  let count = 0
  view.onChange(() => { count++ })
  const parsed = once(events, 'parsed', { signal: t.signal })
  publish()
  await parsed

  const latest = view.latest()
  assert.equal(latest.map.get('second'), latest.first)
  assert.equal([...latest.set][0], latest.first)
  latest.first.date.setTime(8)
  assert.equal(latest.map.get('second')?.date.valueOf(), 8)
  assert.equal(count, 1)
})

test('ignores record property order and new references when their sharing is unchanged', {
  timeout: 5_000,
}, async (t) => {
  const { app, options, publish } = await startWatch(t)
  const events = new EventEmitter()
  await app.plugin(watchConfig('records', { ...options, parse(snapshot) {
    const { first, map, set } = linkedRecords(true)
    if (readCount(snapshot) === 1) return { first, map, set }
    events.emit('parsed')
    return { set, map, first }
  } })).await()
  /** @type {import('@ainess/config-center-client').WatchedConfig<ReturnType<typeof linkedRecords>>} */
  const view = app.get('records')
  let changes = 0
  view.onChange(() => { changes++ })
  const parsed = once(events, 'parsed', { signal: t.signal })
  publish()
  await parsed

  const latest = view.latest()
  assert.equal(latest.map.get('second'), latest.first)
  assert.equal(changes, 0)
})

for (const collection of ['Map', 'Set']) {
  test(`publishes an order-only ${collection} update in a cyclic snapshot`, { timeout: 5_000 }, async (t) => {
    const { app, options, publish } = await startWatch(t)
    const events = new EventEmitter()
    /** @type {number[]} */
    const accessorResults = []
    /** @param {import('@ainess/config-center-client').ConfigSnapshot} snapshot */
    const parse = (snapshot) => {
      const count = readCount(snapshot)
      const keys = count === 1 ? ['east', 'west'] : ['west', 'east']
      /** @type {{ existingSymbols: number, ordered: Map<string, object> | Set<string>, self?: object }} */
      const value = {
        get existingSymbols() {
          const count = Object.getOwnPropertySymbols(this.ordered).length
          accessorResults.push(count)
          return count
        },
        ordered: collection === 'Map' ? new Map() : new Set(keys),
      }
      value.self = value
      if (value.ordered instanceof Map) for (const key of keys) value.ordered.set(key, value)
      if (count === 2) events.emit('parsed')
      return value
    }
    await app.plugin(watchConfig('ordered', { ...options, parse })).await()
    /** @type {import('@ainess/config-center-client').WatchedConfig<ReturnType<typeof parse>>} */
    const view = app.get('ordered')
    /** @type {Readonly<ReturnType<typeof parse>>[]} */
    const changes = []
    view.onChange(value => { changes.push(value) })
    assert.deepEqual(accessorResults, [])
    const parsed = once(events, 'parsed', { signal: t.signal })
    publish()
    await parsed

    assert.deepEqual([...view.initial.ordered.keys()], ['east', 'west'])
    assert.deepEqual([...view.latest().ordered.keys()], ['west', 'east'])
    assert.equal(changes.length, 1)
    assert.equal(changes[0].self, changes[0])
    assert.deepEqual([...changes[0].ordered.keys()], ['west', 'east'])
    assert.deepEqual(Object.getOwnPropertySymbols(changes[0].ordered), [])
    assert.deepEqual(accessorResults, [0, 0])
    if (changes[0].ordered instanceof Map) assert.equal(changes[0].ordered.get('west'), changes[0])
  })
}

test('keeps a null-prototype array as a frozen array without freezing the parser result', async (t) => {
  const { app, options } = await startWatch(t)
  const array = Object.setPrototypeOf([1], null)
  await app.plugin(watchConfig('list', { ...options, parse: () => array })).await()
  /** @type {import('@ainess/config-center-client').WatchedConfig<number[]>} */
  const view = app.get('list')
  const initial = view.initial
  assert.ok(Array.isArray(initial))
  assert.equal(Object.getPrototypeOf(initial), null)
  assert.ok(Object.isFrozen(initial))
  assert.equal(view.latest(), initial)
  array[0] = 2
  assert.equal(initial[0], 1)
})

test('keeps a top-level custom instance owned by the parser', async t => {
  const { app, options } = await startWatch(t)
  class Settings {
    count = 1
  }
  const settings = new Settings()
  await app.plugin(watchConfig('settings', { ...options, parse: () => settings })).await()
  assert.equal(app.get('settings').initial, settings)
  settings.count = 2
  assert.equal(app.get('settings').latest().count, 2)
})

test('stops a working watch on a permanent rejection and retains the last value', { timeout: 5_000 }, async t => {
  const events = new EventEmitter()
  let watches = 0
  const server = await RpcServer.listen({
    host: '127.0.0.1', port: 0,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        watches++
        if (watches === 1) {
          const rejected = once(events, 'reject', { signal })
          yield* configMessageFrames(encodeConfigMessage({
            type: 'snapshot', epoch: 'test', revision: 1, configs: [{ namespace, values: [{ path, value: 1 }] }],
          }))
          await rejected
        }
        throw new RpcError('INVALID_ARGUMENT', 'Watch is permanently rejected')
      },
    }],
  })
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
  })
  const options = { address: server.address, subscriptions, parse: readCount }
  await app.plugin(watchConfig('original', {
    ...options,
    onError: error => { events.emit('reported', error) },
  })).await()
  const reported = once(events, 'reported', { signal: t.signal })
  events.emit('reject')
  const [failure] = await reported
  assert.equal(failure.code, 'INVALID_ARGUMENT')
  await assert.rejects(app.plugin(watchConfig('late', options)).await(), error => error === failure)
  assert.equal(watches, 1)
  assert.equal(app.get('original').latest(), 1)
})
