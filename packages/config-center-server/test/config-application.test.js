import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { configCenter, readConfigValue, subscribeConfig } from '@ainess/config-center-client'
import { configMessageFrames, configWatchMethod, encodeConfigMessage } from '@ainess/config-center-client/protocol'
import { defineApp, defineService, use } from '@ainess/framework'
import { RpcMode, RpcServer } from '@ainess/rpc'

const namespace = 'workers'
const path = ['size']

/** @typedef {import('@ainess/config-center-client').ConfigApplication<number>} Application */

/**
 * @param {import('node:test').TestContext} t
 * @param {Pick<Application, 'applyConfig' | 'dispose'>} application
 */
async function startManagedService(t, application) {
  const events = new EventEmitter()
  const updates = new EventEmitter()
  const server = await RpcServer.listen({
    host: '127.0.0.1', port: 0,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        const pending = on(updates, 'publish', { signal })
        let revision = 0
        try {
          yield* configMessageFrames(encodeConfigMessage({
            type: 'snapshot', epoch: 'workers', revision,
            configs: [{ namespace, values: [{ path, value: 1 }] }],
          }))
          for await (const [value] of pending) {
            yield* configMessageFrames(encodeConfigMessage({
              type: 'delta', epoch: 'workers', revision: ++revision, namespace,
              changes: [{ op: 'set', path, value }],
            }))
          }
        } catch (error) {
          if (!signal.aborted) throw error
        } finally {
          await pending.return?.()
        }
      },
    }],
  })
  const service = defineService('workers', subscribeConfig({
    subscriptions: [{ namespace, paths: [path] }],
    parse(snapshot) {
      const value = readConfigValue(snapshot, namespace, path)
      assert.equal(typeof value, 'number')
      return /** @type {number} */ (value)
    },
    setup(ctx, { config, onApplyConfig }) {
      ctx.effect(() => config.onChange(value => { events.emit('received', value) }))
      onApplyConfig({
        current: config.initial,
        async applyConfig(next, change) {
          events.emit('applying', next, change.current)
          await application.applyConfig(next, change)
        },
        dispose: application.dispose,
      })
      return { latest: config.latest }
    },
  }))
  let retireService = () => Promise.resolve()
  const starting = defineApp({
    services: false,
    plugins: [
      use(configCenter({
        address: server.address,
        onError(error) { events.emit('diagnosed', error) },
      })),
      {
        mount(ctx) {
          const fiber = service.mount(ctx)
          retireService = () => fiber.dispose()
          return fiber
        },
      },
    ],
    entries: [
      use({
        inject: ['workers'],
        /** @param {import('@deepseek-ai/cordis').Context} ctx */
        apply(ctx) {
          ctx.effect(() => () => { events.emit('entry closed') })
        },
      }),
    ],
  }).start({ signal: t.signal })
  t.after(async () => {
    try {
      await starting.then(app => app.stop(), () => {})
    } finally {
      await server.close()
    }
  })
  const app = await starting
  /** @param {string} event */
  const next = event => once(events, event, { signal: t.signal })
  return {
    app,
    events,
    next,
    retireService: () => retireService(),
    /** @param {number} value */
    async publish(value) {
      const received = next('received')
      updates.emit('publish', value)
      assert.deepEqual(await received, [value])
    },
  }
}

function gate() {
  let release = () => {}
  const done = new Promise(resolve => { release = () => resolve(undefined) })
  return { done, release }
}

test('applies changes serially and skips intermediate candidates while a change is in flight', {
  timeout: 5_000,
}, async t => {
  const first = gate()
  const applied = /** @type {number[][]} */ ([])
  const service = await startManagedService(t, {
    async applyConfig(next, { current }) {
      applied.push([next, current])
      if (next === 2) await first.done
    },
  })
  try {
    const applying = service.next('applying')
    await service.publish(2)
    assert.deepEqual(await applying, [2, 1])

    await service.publish(3)
    await service.publish(4)
    assert.deepEqual(applied, [[2, 1]])

    const latest = service.next('applying')
    first.release()
    assert.deepEqual(await latest, [4, 2])
    assert.deepEqual(applied, [[2, 1], [4, 2]])
  } finally {
    first.release()
  }
})

for (const committed of [false, true]) {
  const title = committed ? 'keeps an explicit commit when old-resource cleanup fails' : 'keeps config on failed apply'
  test(title, { timeout: 5_000 }, async t => {
    const failure = new Error(committed ? 'old worker close failed' : 'replacement worker failed to start')
    const service = await startManagedService(t, {
      async applyConfig(next, { commit }) {
        if (next !== 2) return
        if (committed) commit()
        await Promise.resolve()
        throw failure
      },
    })
    const diagnosed = service.next('diagnosed')
    await service.publish(2)
    assert.deepEqual(await diagnosed, [failure])

    const applying = service.next('applying')
    await service.publish(3)
    assert.deepEqual(await applying, [3, committed ? 2 : 1])
  })
}

test('drains entries, cancels in-flight work, drops queued values and disposes after work settles', {
  timeout: 5_000,
}, async t => {
  const applying = gate()
  const disposed = t.mock.fn()
  const phases = /** @type {string[]} */ ([])
  const calls = /** @type {number[]} */ ([])
  const cancelled = new EventEmitter()
  const service = await startManagedService(t, {
    async applyConfig(next, { signal }) {
      calls.push(next)
      signal.addEventListener('abort', () => {
        phases.push('cancel apply')
        cancelled.emit('abort')
      }, { once: true })
      await applying.done
      phases.push('settle apply')
      signal.throwIfAborted()
    },
    dispose() {
      phases.push('dispose')
      disposed()
    },
  })
  try {
    service.events.once('entry closed', () => { phases.push('close entry') })
    const started = service.next('applying')
    await service.publish(2)
    await started
    await service.publish(3)

    const interrupted = once(cancelled, 'abort', { signal: t.signal })
    const stopping = service.app.stop()
    await interrupted
    assert.deepEqual(phases, ['close entry', 'cancel apply'])
    assert.equal(disposed.mock.callCount(), 0)

    applying.release()
    await stopping
    assert.deepEqual(phases, ['close entry', 'cancel apply', 'settle apply', 'dispose'])
    assert.deepEqual(calls, [2])
    assert.equal(disposed.mock.callCount(), 1)
  } finally {
    applying.release()
  }
})

test('stops applying updates when a service retires while its dependent is draining', {
  timeout: 5_000,
}, async t => {
  const inFlight = gate()
  const draining = gate()
  const calls = /** @type {number[]} */ ([])
  /** @type {AbortSignal | undefined} */
  let applying
  const service = await startManagedService(t, {
    async applyConfig(next, { signal }) {
      calls.push(next)
      if (next !== 2) return
      applying = signal
      await inFlight.done
    },
  })
  const consumer = service.app.ctx.plugin({
    inject: ['workers'],
    apply(ctx) {
      ctx.effect(() => () => {
        service.events.emit('consumer draining')
        return draining.done
      })
    },
  })
  await consumer.await()
  let retirement
  try {
    const started = service.next('applying')
    await service.publish(2)
    await started
    const cleanupStarted = service.next('consumer draining')
    retirement = service.retireService()
    await cleanupStarted
    assert.equal(applying?.aborted, true)

    await service.publish(3)
    inFlight.release()
    await setImmediate()
    assert.deepEqual(calls, [2])
  } finally {
    inFlight.release()
    draining.release()
    await retirement
  }
})
