import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { defineApp, use } from '../dist/index.js'

/** @typedef {import('@deepseek-ai/cordis').Context} Context */

function gate() {
  let release = () => {}
  const promise = new Promise((resolve) => { release = () => resolve(undefined) })
  return { promise, release }
}

test('object plans mount using the already checked installer and its receiver', async () => {
  let reads = 0
  const entry = {
    get mount() {
      reads++
      const mount = /** @this {object} @param {Context} ctx */ function (ctx) {
        assert.equal(this, entry)
        return ctx.plugin(() => {})
      }
      return Object.defineProperty(mount, 'length', { get() { assert.fail('Only invoke the installer') } })
    },
  }
  const app = defineApp({ plugins: { entry } })
  for (let start = 0; start < 2; start++) {
    const running = await app.start()
    await running.stop()
  }
  assert.equal(reads, 1)
})

test('a synchronous config factory is evaluated for each independent start', async (t) => {
  let runs = 0
  let profile = 'current'
  const app = defineApp(() => {
    const settings = { revision: ++runs, profile }
    return {
      plugins: {
        settings: use((ctx) => { ctx.provide('settings', settings) }),
      },
    }
  })
  assert.equal(runs, 0)
  const starts = [app.start(), app.start({ signal: new AbortController().signal })]
  profile = 'updated'
  const [first, second] = await Promise.all(starts)
  t.after(() => first.stop())
  t.after(() => second.stop())
  assert.notEqual(first.ctx, second.ctx)
  assert.deepEqual(first.ctx.get('settings'), { revision: 1, profile: 'current' })
  assert.deepEqual(second.ctx.get('settings'), { revision: 2, profile: 'current' })
})

test('an asynchronous config factory prepares the plan before mounting an entry', { timeout: 5_000 }, async (t) => {
  const preparing = gate()
  const ready = gate()
  const controller = new AbortController()
  let mounted = 0
  const app = defineApp(async ({ signal }) => {
    assert.equal(signal, controller.signal)
    preparing.release()
    await ready.promise
    return { entries: { worker: use(() => { mounted++ }) } }
  })
  const starting = app.start({ signal: controller.signal })
  t.after(async () => {
    ready.release()
    await starting.then((running) => running.stop(), () => {})
  })
  await preparing.promise
  assert.equal(mounted, 0)
  ready.release()
  await starting
  assert.equal(mounted, 1)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('aborting config preparation stops waiting and discards a late startup plan', { timeout: 5_000 }, async () => {
  const preparing = gate()
  const ready = gate()
  const controller = new AbortController()
  const cause = new Error('configuration cancelled')
  let evaluations = 0
  let mounted = false
  const app = defineApp(async () => {
    evaluations++
    preparing.release()
    await ready.promise
    return { entries: { web: use(() => { mounted = true }) } }
  })

  await assert.rejects(app.start({ signal: AbortSignal.abort(cause) }), (error) => error === cause)
  assert.equal(evaluations, 0)
  const starting = app.start({ signal: controller.signal })
  const cancelled = assert.rejects(starting, (error) => error === cause)
  try {
    await preparing.promise
    controller.abort(cause)
    await cancelled
    assert.equal(evaluations, 1)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  } finally {
    ready.release()
  }
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(mounted, false)
})

test('factory errors and invalid returned configs reject start', async () => {
  const cause = new Error('configuration source was unavailable')
  await assert.rejects(defineApp(() => { throw cause }).start(), (error) => error === cause)
  await assert.rejects(defineApp(async () => { throw cause }).start(), (error) => error === cause)
  await assert.rejects(defineApp(() => ({ startupTimeoutMs: 0 })).start(), /startupTimeoutMs/)
  assert.throws(() => defineApp({ startupTimeoutMs: 0 }), /startupTimeoutMs/)
})

test('drains every entry before disposing application plugins', { timeout: 5000 }, async (t) => {
  const workerPreparing = gate()
  const workerReady = gate()
  const workerDraining = gate()
  const releaseWorker = gate()
  const firstDraining = gate()
  const releaseFirst = gate()
  const firstDrained = gate()
  /** @type {string[]} */
  const disposed = []
  const definition = defineApp({
    startupTimeoutMs: 3000,
    plugins: {
      provider: use((ctx) => {
        ctx.provide('resource', {})
        ctx.effect(() => () => { disposed.push('provider') })
      }),
    },
    entries: {
      first: use((ctx) => {
        ctx.effect(() => async () => {
          firstDraining.release()
          await releaseFirst.promise
          disposed.push('first')
          firstDrained.release()
        })
      }),
      worker: use(async (ctx) => {
        ctx.effect(() => async () => {
          workerDraining.release()
          await releaseWorker.promise
          disposed.push('worker')
        })
        assert.ok(ctx.get('resource'))
        workerPreparing.release()
        await workerReady.promise
      }),
      disabled: false,
    },
  })

  let started = false
  const startup = definition.start().then((app) => {
    started = true
    return app
  })
  t.after(async () => {
    workerReady.release()
    releaseWorker.release()
    releaseFirst.release()
    await startup.then((app) => app.stop(), () => {})
  })

  await workerPreparing.promise
  assert.equal(started, false)
  workerReady.release()
  const app = await startup
  const stop = app.stop()
  assert.equal(stop, app.stop())
  await Promise.all([firstDraining.promise, workerDraining.promise])
  assert.ok(app.ctx.get('resource'))
  releaseFirst.release()
  await firstDrained.promise
  assert.deepEqual(disposed, ['first'])
  assert.ok(app.ctx.get('resource'))
  releaseWorker.release()
  await stop
  assert.deepEqual(disposed, ['first', 'worker', 'provider'])
  assert.equal(app.ctx.get('resource'), undefined)
})

test('a synchronous disposal notification shares the original stop task', { timeout: 5_000 }, async (t) => {
  const draining = gate()
  const releaseEntry = gate()
  const providerDisposed = t.mock.fn()
  const running = await defineApp({
    plugins: { provider: use((ctx) => { ctx.effect(() => () => { providerDisposed() }) }) },
    entries: {
      web: use((ctx) => {
        ctx.effect(() => async () => {
          draining.release()
          await releaseEntry.promise
        })
      }),
    },
  }).start()
  /** @type {Promise<void> | undefined} */
  let reentrantStop
  running.ctx.on('internal/plugin', (fiber) => {
    if (fiber.uid === null) reentrantStop ??= running.stop()
  })

  const stopping = running.stop()
  t.after(async () => {
    releaseEntry.release()
    await Promise.all([stopping, reentrantStop])
  })
  await draining.promise
  assert.equal(reentrantStop, stopping)
  assert.equal(providerDisposed.mock.callCount(), 0)
  releaseEntry.release()
  await stopping
  assert.equal(providerDisposed.mock.callCount(), 1)
})

test('startup can finish after one minute when the timeout is omitted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ready = gate()
  const app = defineApp({
    plugins: { waiting: use(async () => { await ready.promise }) },
  })

  const startup = app.start()
  t.mock.timers.tick(60_000)
  ready.release()
  const running = await startup
  await running.stop()
})

for (const phase of ['plugins', 'entries']) {
  test(`startup rejects when synchronous ${phase} work exceeds its deadline`, { timeout: 5_000 }, async (t) => {
    const disposed = t.mock.fn()
    const entryOpened = t.mock.fn()
    const idle = new Int32Array(new SharedArrayBuffer(4))
    const slow = use(ctx => {
      ctx.effect(() => () => { disposed() })
      Atomics.wait(idle, 0, 0, 120)
    })
    const app = defineApp({
      startupTimeoutMs: 100,
      plugins: phase === 'plugins' ? { slow } : undefined,
      entries: phase === 'entries' ? { slow } : { web: use(() => { entryOpened() }) },
    })

    const starting = app.start()
    t.after(() => starting.then(running => running.stop(), () => {}))
    await assert.rejects(starting, { message: 'Application startup timed out after 100 ms' })
    assert.equal(disposed.mock.callCount(), 1)
    assert.equal(entryOpened.mock.callCount(), 0)
  })
}

test('a pending plugin reports missing injections without starting an entry', async () => {
  let disposed = false
  const app = defineApp({
    plugins: {
      missing: use({ inject: ['requiredService'], apply: () => assert.fail('Missing service was injected') }),
      provider: use((ctx) => { ctx.effect(() => () => { disposed = true }) }),
    },
    entries: { web: use(() => assert.fail('Entry was opened')) },
    startupTimeoutMs: 40,
  })

  await assert.rejects(app.start(), /plugins\.missing.*requiredService/)
  assert.equal(disposed, true)
})

test('an entry is not mounted if a plugin is disposed while startup is yielding', async () => {
  let disposeProvider = () => Promise.resolve()
  let mounted = false
  const app = defineApp({
    startupTimeoutMs: 500,
    plugins: {
      provider: use((ctx) => {
        ctx.provide('startupDependency', {})
        disposeProvider = ctx.fiber.dispose
      }),
      consumer: use({
        inject: ['startupDependency'],
        /** @param {Context} ctx */
        apply(ctx) {
          ctx.on('internal/status', (fiber) => {
            if (fiber === ctx.fiber && fiber.state === 2) queueMicrotask(() => { void disposeProvider() })
          })
        },
      }),
    },
    entries: {
      web: {
        mount(ctx) {
          mounted = true
          return ctx.plugin(() => {})
        },
      },
    },
  })

  await assert.rejects(app.start(), /plugins\.provider was disposed/)
  assert.equal(mounted, false)
})

test('a failed entry rolls back the whole entry group, including an entry still starting', async () => {
  const preparing = gate()
  const resume = gate()
  const cancelPending = gate()
  const cause = new Error('entry could not start')
  /** @type {string[]} */
  const disposed = []
  const app = defineApp({
    plugins: { provider: use((ctx) => { ctx.effect(() => () => { disposed.push('provider') }) }) },
    entries: {
      active: use((ctx) => { ctx.effect(() => () => { disposed.push('active') }) }),
      pending: use(async (ctx) => {
        ctx.on('internal/plugin', (fiber) => {
          if (fiber === ctx.fiber && fiber.uid === null) {
            cancelPending.release()
            resume.release()
          }
        })
        await ctx.effect(async () => {
          preparing.release()
          await resume.promise
          return () => { disposed.push('pending') }
        })
      }),
      failed: use(async () => {
        await preparing.promise
        throw cause
      }),
    },
  })

  await assert.rejects(app.start(), (error) => error instanceof Error
    && error.cause === cause && /entries\.failed/.test(error.message))
  await cancelPending.promise
  assert.deepEqual(disposed.slice(0, -1).sort(), ['active', 'pending'])
  assert.equal(disposed.at(-1), 'provider')
})

test('drains a partially mounted entry before releasing application plugins', async () => {
  const cause = new Error('entry mount failed after creating a Fiber')
  /** @type {string[]} */
  const disposed = []
  const app = defineApp({
    plugins: { provider: use((ctx) => { ctx.effect(() => () => { disposed.push('provider') }) }) },
    entries: {
      partial: {
        mount(ctx) {
          const entry = ctx.plugin(() => {})
          entry.ctx.effect(() => async () => {
            await new Promise((resolve) => setImmediate(resolve))
            disposed.push('entry')
          })
          throw cause
        },
      },
    },
  })

  await assert.rejects(app.start(), (error) => error instanceof Error && error.cause === cause)
  assert.deepEqual(disposed, ['entry', 'provider'])
})

test('an aborted startup rolls back, and starting the same definition again creates a fresh scope', async () => {
  const abort = new AbortController()
  const preparing = gate()
  let disposed = 0
  const app = defineApp({
    plugins: { service: use((ctx) => { ctx.effect(() => () => { disposed++ }) }) },
    entries: { entry: use(() => { preparing.release() }) },
  })
  const reason = new Error('cancelled by host')
  const startup = app.start({ signal: abort.signal })
  await preparing.promise
  abort.abort(reason)
  await assert.rejects(startup, (error) => error === reason)
  assert.equal(disposed, 1)

  const first = await app.start()
  const second = await app.start()
  assert.notEqual(first.ctx, second.ctx)
  await Promise.all([first.stop(), second.stop()])
  assert.equal(disposed, 3)
})

test('rejects malformed configuration before mounting any plugins', () => {
  assert.throws(() => defineApp({
    entries: {
      // @ts-expect-error Checks JavaScript configuration at runtime.
      broken: true,
    },
  }), /entries\.broken/)
  // @ts-expect-error The public key is entries.
  assert.throws(() => defineApp({ entry: use(() => {}) }), /entry/)
  assert.throws(() => defineApp({ startupTimeoutMs: -1 }), /startupTimeoutMs/)
})
