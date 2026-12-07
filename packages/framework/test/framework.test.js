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

test('rejects named plugin and entry groups in static and factory configs', async () => {
  const item = use(() => assert.fail('Invalid config must not mount an installation item'))
  for (const group of ['plugins', 'entries']) {
    const config = /** @type {import('../dist/index.js').AppConfig} */ ({ [group]: { item } })
    const error = { name: 'TypeError', message: new RegExp(`${group} must be an array`) }
    assert.throws(() => defineApp(config), error)
    await assert.rejects(defineApp(() => config).start(), error)
    await assert.rejects(defineApp(async () => config).start(), error)
  }
})

test('entry arrays wait for each Fiber before mounting the next enabled entry', { timeout: 5_000 }, async (t) => {
  const firstStarted = gate()
  const firstReady = gate()
  const secondMounted = t.mock.fn()
  const secondStarted = t.mock.fn()
  /** @type {string[]} */
  const disposed = []
  const app = defineApp({
    services: false,
    plugins: Object.freeze([false, use(ctx => {
      ctx.effect(() => () => { disposed.push('plugin') })
    })]),
    entries: Object.freeze([
      use({
        name: 'first-listener',
        /** @param {Context} ctx */
        async apply(ctx) {
          ctx.effect(() => () => { disposed.push('first') })
          ctx.provide('entryResource', {})
          firstStarted.release()
          await firstReady.promise
        },
      }),
      false,
      {
        /** @param {Context} ctx */
        mount(ctx) {
          secondMounted()
          return ctx.plugin({
            inject: ['entryResource'],
            /** @param {Context} child */
            apply(child) {
              assert.ok(child.get('entryResource'))
              secondStarted()
              child.effect(() => () => { disposed.push('second') })
            },
          })
        },
      },
    ]),
  })
  const starting = app.start()
  t.after(async () => {
    firstReady.release()
    await starting.then(running => running.stop(), () => {})
  })
  await firstStarted.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(secondMounted.mock.callCount(), 0)
  firstReady.release()
  const running = await starting
  assert.equal(secondMounted.mock.callCount(), 1)
  assert.equal(secondStarted.mock.callCount(), 1)
  await running.stop()
  assert.deepEqual(disposed.slice(0, -1).sort(), ['first', 'second'])
  assert.equal(disposed.at(-1), 'plugin')
})

for (const interruption of ['failure', 'cancellation', 'disposal']) {
  test(`an entry array stops after ${interruption} and drains every mounted entry`, { timeout: 5_000 }, async t => {
    const secondStarted = gate()
    const finishSecond = gate()
    const controller = new AbortController()
    const cause = new Error(`listener ${interruption}`)
    const thirdMounted = t.mock.fn((/** @type {Context} */ ctx) => ctx.plugin(() => {}))
    let disposeSecond = () => Promise.resolve()
    /** @type {string[]} */
    const disposed = []
    const first = {
      name: 'http-listener',
      /** @param {Context} ctx */
      apply(ctx) { ctx.effect(() => () => { disposed.push('first') }) },
    }
    const second = {
      name: first.name,
      /** @param {Context} ctx */
      async apply(ctx) {
        disposeSecond = ctx.fiber.dispose
        ctx.on('internal/plugin', fiber => {
          if (fiber === ctx.fiber && fiber.uid === null) finishSecond.release()
        })
        await ctx.effect(async () => {
          secondStarted.release()
          await finishSecond.promise
          return () => { disposed.push('second') }
        })
        if (interruption === 'failure') throw cause
      },
    }
    const app = defineApp({
      services: false,
      plugins: [use(ctx => { ctx.effect(() => () => { disposed.push('plugin') }) })],
      entries: [use(first), false, use(second), { mount: thirdMounted }],
    })
    const starting = app.start({ signal: controller.signal })
    const rejected = assert.rejects(starting, error => {
      if (interruption === 'cancellation') return error === cause
      assert.ok(error instanceof Error)
      if (interruption === 'disposal') {
        assert.equal(error.message, 'http-listener (entries[2]) was disposed during startup')
      } else {
        assert.equal(error.message, 'Failed to start http-listener (entries[2])')
        assert.equal(error.cause, cause)
      }
      return true
    })
    t.after(async () => {
      finishSecond.release()
      await starting.then(running => running.stop(), () => {})
    })
    await secondStarted.promise
    if (interruption === 'cancellation') controller.abort(cause)
    else if (interruption === 'disposal') await disposeSecond()
    else finishSecond.release()
    await rejected
    assert.equal(thirdMounted.mock.callCount(), 0)
    assert.deepEqual(disposed.slice(0, -1).sort(), ['first', 'second'])
    assert.equal(disposed.at(-1), 'plugin')
  })
}

test('an entry array uses one deadline and reports the name, position, and missing injections', {
  timeout: 5_000,
}, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const firstStarted = gate()
  const firstReady = gate()
  const secondMounted = gate()
  const thirdMounted = t.mock.fn((/** @type {Context} */ ctx) => ctx.plugin(() => {}))
  const firstDisposed = t.mock.fn()
  const app = defineApp({
    services: false,
    startupTimeoutMs: 1_000,
    entries: [
      use(async ctx => {
        ctx.effect(() => () => { firstDisposed() })
        firstStarted.release()
        await firstReady.promise
      }),
      false,
      use({
        name: 'http-listener',
        get inject() {
          secondMounted.release()
          return ['requiredService']
        },
        apply() { assert.fail('Missing service was injected') },
      }),
      { mount: thirdMounted },
    ],
  })
  const starting = app.start()
  const rejected = assert.rejects(starting, {
    message: 'Application startup timed out after 1000 ms waiting for http-listener (entries[2]) (missing requiredService)',
  })
  t.after(async () => {
    firstReady.release()
    t.mock.timers.tick(1_000)
    await starting.then(running => running.stop(), () => {})
  })
  await firstStarted.promise
  t.mock.timers.tick(600)
  firstReady.release()
  await secondMounted.promise
  t.mock.timers.tick(400)
  await rejected
  assert.equal(thirdMounted.mock.callCount(), 0)
  assert.equal(firstDisposed.mock.callCount(), 1)
})

test('reports the entry that became ready only after its synchronous work exceeded the deadline', async t => {
  const cleanup = t.mock.fn()
  const nextMount = t.mock.fn((/** @type {Context} */ ctx) => ctx.plugin(() => {}))
  const app = defineApp({
    services: false,
    startupTimeoutMs: 100,
    entries: [
      use(function slowListener(ctx) {
        ctx.effect(() => () => { cleanup() })
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120)
      }),
      { mount: nextMount },
    ],
  })

  const starting = app.start()
  t.after(() => starting.then(running => running.stop(), () => {}))
  await assert.rejects(starting, /Application startup timed out after 100 ms.*slowListener \(entries\[0\]\)/)
  assert.equal(nextMount.mock.callCount(), 0)
  assert.equal(cleanup.mock.callCount(), 1)
})

test('a named plugin mount failure keeps its original cause and prevents later mounts', async t => {
  const cause = new Error('failed to read Cordis plugin config')
  const laterMounted = t.mock.fn((/** @type {Context} */ ctx) => ctx.plugin(() => {}))
  await assert.rejects(defineApp({
    services: false,
    entries: [
      false,
      use({
        name: 'http-listener',
        /** @returns {never} */
        get Config() { throw cause },
        apply() { assert.fail('Plugin should fail before apply') },
      }),
      { mount: laterMounted },
    ],
  }).start(), error => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, 'Failed to mount http-listener (entries[1])')
    assert.equal(error.cause, cause)
    return true
  })
  assert.equal(laterMounted.mock.callCount(), 0)
})

test('disposing an earlier entry interrupts a later entry waiting on its service', { timeout: 5_000 }, async t => {
  const secondStarted = gate()
  const finishSecond = gate()
  const secondDisposed = t.mock.fn()
  const thirdMounted = t.mock.fn((/** @type {Context} */ ctx) => ctx.plugin(() => {}))
  let disposeFirst = () => Promise.resolve()
  const app = defineApp({
    services: false,
    entries: [
      use({
        name: 'entry-provider',
        /** @param {Context} ctx */
        apply(ctx) {
          disposeFirst = ctx.fiber.dispose
          ctx.provide('entryResource', {})
        },
      }),
      use({
        name: 'entry-consumer',
        inject: ['entryResource'],
        /** @param {Context} ctx */
        async apply(ctx) {
          ctx.on('internal/plugin', fiber => {
            if (fiber === ctx.fiber && fiber.uid === null) finishSecond.release()
          })
          ctx.effect(() => () => { secondDisposed() })
          secondStarted.release()
          await finishSecond.promise
        },
      }),
      { mount: thirdMounted },
    ],
  })
  const controller = new AbortController()
  const starting = app.start({ signal: controller.signal })
  t.after(async () => {
    controller.abort()
    finishSecond.release()
    await starting.then(running => running.stop(), () => {})
  })
  await secondStarted.promise
  await new Promise(resolve => setImmediate(resolve))
  const disposing = disposeFirst()
  await assert.rejects(starting, { message: 'entry-provider (entries[0]) was disposed during startup' })
  await disposing
  assert.equal(secondDisposed.mock.callCount(), 1)
  assert.equal(thirdMounted.mock.callCount(), 0)
})

test('named and anonymous entries retain their configuration positions in diagnostics', async () => {
  const cause = new Error('listener refused to start')
  const named = defineApp({ services: false, entries: [use(function listen() { throw cause })] })
  const anonymous = defineApp({ services: false, entries: [false, use(() => { throw cause })] })
  for (const [app, message] of /** @type {const} */ ([
    [named, 'Failed to start listen (entries[0])'],
    [anonymous, 'Failed to start entries[1]'],
  ])) {
    await assert.rejects(app.start(), error => {
      assert.ok(error instanceof Error)
      assert.equal(error.message, message)
      assert.equal(error.cause, cause)
      return true
    })
  }
})

for (const factory of ['synchronous', 'asynchronous']) {
  test(`${factory} config factories accept plugin and entry arrays`, async () => {
    let started = 0
    /** @returns {import('../dist/index.js').AppConfig} */
    function create() {
      const service = use(ctx => { ctx.provide('entryResource', {}) })
      const entry = use({
        inject: ['entryResource'],
        apply() { started++ },
      })
      return { plugins: [false, service], entries: [entry, false], services: false }
    }
    const running = await defineApp(factory === 'synchronous' ? create : async () => create()).start()
    try {
      assert.equal(started, 1)
    } finally {
      await running.stop()
    }
  })
}

test('static plans mount using the already checked installer and its receiver', async () => {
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
  const app = defineApp({ plugins: [entry] })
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
      plugins: [use((ctx) => { ctx.provide('settings', settings) })],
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
    return { entries: [use(() => { mounted++ })] }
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
    return { entries: [use(() => { mounted = true })] }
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
    plugins: [
      use((ctx) => {
        ctx.provide('resource', {})
        ctx.effect(() => () => { disposed.push('provider') })
      }),
    ],
    entries: [
      use((ctx) => {
        ctx.effect(() => async () => {
          firstDraining.release()
          await releaseFirst.promise
          disposed.push('first')
          firstDrained.release()
        })
      }),
      use(async (ctx) => {
        ctx.effect(() => async () => {
          workerDraining.release()
          await releaseWorker.promise
          disposed.push('worker')
        })
        assert.ok(ctx.get('resource'))
        workerPreparing.release()
        await workerReady.promise
      }),
      false,
    ],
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
    plugins: [use((ctx) => { ctx.effect(() => () => { providerDisposed() }) })],
    entries: [
      use((ctx) => {
        ctx.effect(() => async () => {
          draining.release()
          await releaseEntry.promise
        })
      }),
    ],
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
    plugins: [use(async () => { await ready.promise })],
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
      services: false,
      startupTimeoutMs: 100,
      plugins: phase === 'plugins' ? [slow] : undefined,
      entries: phase === 'entries' ? [slow] : [use(() => { entryOpened() })],
    })

    const starting = app.start()
    t.after(() => starting.then(running => running.stop(), () => {}))
    await assert.rejects(starting, { message: `Application startup timed out after 100 ms (last mounted ${phase}[0])` })
    assert.equal(disposed.mock.callCount(), 1)
    assert.equal(entryOpened.mock.callCount(), 0)
  })
}

test('a pending plugin reports missing injections without starting an entry', async () => {
  let disposed = false
  const app = defineApp({
    services: false,
    plugins: [
      use({ inject: ['requiredService'], apply: () => assert.fail('Missing service was injected') }),
      use((ctx) => { ctx.effect(() => () => { disposed = true }) }),
    ],
    entries: [use(() => assert.fail('Entry was opened'))],
    startupTimeoutMs: 40,
  })

  await assert.rejects(app.start(), /plugins\[0\].*requiredService/)
  assert.equal(disposed, true)
})

test('an entry is not mounted if a plugin is disposed while startup is yielding', async () => {
  let disposeProvider = () => Promise.resolve()
  let mounted = false
  const app = defineApp({
    startupTimeoutMs: 500,
    plugins: [
      use((ctx) => {
        ctx.provide('startupDependency', {})
        disposeProvider = ctx.fiber.dispose
      }),
      use({
        inject: ['startupDependency'],
        /** @param {Context} ctx */
        apply(ctx) {
          ctx.on('internal/status', (fiber) => {
            if (fiber === ctx.fiber && fiber.state === 2) queueMicrotask(() => { void disposeProvider() })
          })
        },
      }),
    ],
    entries: [
      {
        mount(ctx) {
          mounted = true
          return ctx.plugin(() => {})
        },
      },
    ],
  })

  await assert.rejects(app.start(), /plugins\[0\] was disposed/)
  assert.equal(mounted, false)
})

test('drains a partially mounted entry before releasing application plugins', async () => {
  const cause = new Error('entry mount failed after creating a Fiber')
  /** @type {string[]} */
  const disposed = []
  const app = defineApp({
    plugins: [use((ctx) => { ctx.effect(() => () => { disposed.push('provider') }) })],
    entries: [
      {
        mount(ctx) {
          const entry = ctx.plugin(() => {})
          entry.ctx.effect(() => async () => {
            await new Promise((resolve) => setImmediate(resolve))
            disposed.push('entry')
          })
          throw cause
        },
      },
    ],
  })

  await assert.rejects(app.start(), (error) => error instanceof Error && error.cause === cause)
  assert.deepEqual(disposed, ['entry', 'provider'])
})

test('an aborted startup rolls back, and starting the same definition again creates a fresh scope', async () => {
  const abort = new AbortController()
  const preparing = gate()
  let disposed = 0
  const app = defineApp({
    plugins: [use((ctx) => { ctx.effect(() => () => { disposed++ }) })],
    entries: [use(() => { preparing.release() })],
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
  // @ts-expect-error Checks JavaScript array configuration at runtime.
  assert.throws(() => defineApp({ entries: [false, true] }), /entries\[1\]/)
  // @ts-expect-error The public key is entries.
  assert.throws(() => defineApp({ entry: use(() => {}) }), /entry/)
  assert.throws(() => defineApp({ startupTimeoutMs: -1 }), /startupTimeoutMs/)
})
