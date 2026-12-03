import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { readConfigValue, watchConfig } from '@ainess/config-center-client'
import { configMessageFrames, configWatchMethod, encodeConfigMessage } from '@ainess/config-center-client/protocol'
import { RpcMode, RpcServer } from '@ainess/rpc'
import { Context } from '@deepseek-ai/cordis'

const namespace = 'example'
const path = ['count']
const subscriptions = [{ namespace, paths: [path] }]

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
