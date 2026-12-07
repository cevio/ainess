import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { applyWithConfig, configCenter, readConfigOptions, readConfigValue, switchWithConfig } from '@ainess/config-center-client'
import { configMessageFrames, configWatchMethod, encodeConfigMessage } from '@ainess/config-center-client/protocol'
import { waitForSignal } from '@ainess/runtime/abort'
import { watchStartupInterruption } from '@ainess/runtime/cordis'
import { RpcMode, RpcServer } from '@ainess/rpc'
import { Context } from '@deepseek-ai/cordis'

const serviceKey = 'switchableConnection'
const namespace = 'connection'
const path = ['generation']

/** @typedef {import('@deepseek-ai/cordis').Plugin.Object<{ generation: number }>} ConnectionPlugin */
/** @typedef {Parameters<typeof switchWithConfig<ConnectionPlugin, typeof serviceKey>>[1]} ConnectionSwitchOptions */

function deferred() {
  /** @type {(value: unknown) => void} */
  let resolve = () => {}
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {string[]} path
 * @param {import('@ainess/config-center-client').ConfigValue} initial
 */
async function openWatch(t, path, initial) {
  const events = new EventEmitter()
  const received = new EventEmitter()
  const server = await RpcServer.listen({
    host: '127.0.0.1', port: 0,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        const updates = on(received, 'publish', { signal })
        try {
          let revision = 0
          yield* configMessageFrames(encodeConfigMessage({
            type: 'snapshot', epoch: namespace, revision,
            configs: [{ namespace, values: [{ path, value: initial }] }],
          }))
          for await (const [value] of updates) {
            yield* configMessageFrames(encodeConfigMessage({
              type: 'delta', epoch: namespace, revision: ++revision, namespace,
              changes: [{ op: 'set', path, value }],
            }))
          }
        } catch (error) {
          if (!signal.aborted) throw error
        } finally {
          await updates.return?.()
          events.emit('watchClosed')
        }
      },
    }],
  })

  const ctx = new Context()
  /** @type {Promise<void> | undefined} */
  let stopping
  const stop = () => stopping ??= ctx.fiber.dispose()
  /** @param {string} event */
  const next = event => {
    const result = once(events, event, { signal: t.signal })
    void result.catch(() => {})
    return result
  }
  t.after(async () => {
    try {
      await waitForSignal(stop(), AbortSignal.timeout(2_000))
    } finally {
      await server.close()
    }
  })
  await ctx.plugin(configCenter({ address: server.address, onError: error => events.emit('failure', error) })).await()
  return { ctx, events, received, next, stop }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {(generation: number, signal: AbortSignal) => void | Promise<void>} [connect]
 * @param {ConnectionSwitchOptions['beginDrain']} [beginDrain]
 * @param {Pick<ConnectionSwitchOptions, 'validateUpdate' | 'preparePublish' | 'waitForDrain'>} [hooks]
 */
async function startConnection(t, connect, beginDrain, hooks) {
  const { ctx, events, received, next, stop } = await openWatch(t, path, 1)
  const starts = /** @type {number[]} */ ([])
  const closed = /** @type {number[]} */ ([])
  const binding = switchWithConfig({
    /** @param {Context} child @param {{ generation: number }} options */
    async apply(child, { generation }) {
      starts.push(generation)
      const connection = { generation, open: false }
      child.provide(serviceKey, connection)
      child.effect(() => () => {
        connection.open = false
        closed.push(generation)
        events.emit('closed', generation)
      })
      const startup = new AbortController()
      const stopWatching = watchStartupInterruption(child, () => startup.abort())
      try {
        events.emit('connecting', generation)
        await connect?.(generation, startup.signal)
        startup.signal.throwIfAborted()
        connection.open = true
      } finally {
        stopWatching()
      }
    },
  }, {
    serviceKey,
    beginDrain,
    ...hooks,
    subscriptions: [{ namespace, paths: [path] }],
    parse(snapshot) {
      const generation = readConfigValue(snapshot, namespace, path)
      if (typeof generation !== 'number') throw new TypeError('Expected connection generation')
      events.emit(`parsed:${generation}`)
      return { generation }
    },
  })
  const configured = await ctx.plugin(binding).await()

  return { ctx, starts, closed, stop, next, retire: () => configured.dispose(),
    /** @param {number} generation */
    async publish(generation) {
      const parsed = next(`parsed:${generation}`)
      received.emit('publish', generation)
      await parsed
    },
  }
}

test('a failed drain notification is reported without interrupting provider retirement', { timeout: 5_000 }, async t => {
  const failure = new Error('drain hook failed')
  const worker = await startConnection(t, undefined, () => { throw failure })
  const cleanups = /** @type {number[]} */ ([])
  const consumer = await worker.ctx.plugin({
    inject: [serviceKey],
    apply(ctx) {
      const { generation } = ctx.get(serviceKey)
      ctx.effect(() => () => { cleanups.push(generation) })
    },
  }).await()
  try {
    const diagnosed = worker.next('failure')
    await worker.retire()
    assert.deepEqual(await diagnosed, [failure])
    assert.deepEqual(cleanups, [1])
    assert.deepEqual(worker.closed, [1])
  } finally {
    await consumer.dispose()
  }
})

test('a failed candidate leaves the same live connection and consumer in place', { timeout: 5_000 }, async t => {
  const attempt = deferred()
  const failure = new Error('candidate could not connect')
  const worker = await startConnection(t, async generation => {
    if (generation !== 2) return
    await attempt.promise
    throw failure
  })
  const old = worker.ctx.get(serviceKey)
  const setups = /** @type {number[]} */ ([])
  const cleanups = /** @type {number[]} */ ([])
  await worker.ctx.plugin({
    inject: [serviceKey],
    /** @param {Context} child */
    apply(child) {
      const resource = child.get(serviceKey)
      setups.push(resource.generation)
      child.effect(() => () => { cleanups.push(resource.generation) })
    },
  }).await()

  try {
    const connecting = worker.next('connecting')
    const reported = worker.next('failure')
    await worker.publish(2)
    assert.deepEqual(await connecting, [2])
    assert.equal(worker.ctx.get(serviceKey), old)
    assert.equal(old.open, true)
    assert.deepEqual(cleanups, [])
    attempt.resolve(undefined)

    assert.deepEqual(await reported, [failure])
    assert.equal(worker.ctx.get(serviceKey), old)
    assert.equal(old.open, true)
    assert.deepEqual(worker.starts, [1, 2])
    assert.deepEqual(worker.closed, [2])
    assert.deepEqual(setups, [1])
    assert.deepEqual(cleanups, [])
  } finally {
    attempt.resolve(undefined)
  }
})

test('rejects targets with Cordis-owned injection lifecycles before subscribing', () => {
  const target = { apply() {}, inject: ['registryClient'] }
  assert.throws(() => switchWithConfig(target, {
    serviceKey,
    subscriptions: [{ namespace, paths: [path] }],
    parse: () => undefined,
  }), /required dependencies|declare.*inject/)
})

test('validates asynchronously before opening a candidate and keeps reading after rejection', {
  timeout: 5_000,
}, async t => {
  const entered = deferred()
  const finish = deferred()
  const failure = new Error('configuration was rejected')
  let shouldReject = false
  const worker = await startConnection(t, undefined, undefined, {
    async validateUpdate({ generation }) {
      if (generation !== 2) return
      entered.resolve(undefined)
      await finish.promise
      if (shouldReject) throw failure
    },
  })
  try {
    const reported = worker.next('failure')
    await worker.publish(2)
    await entered.promise
    await setImmediate()
    assert.deepEqual(worker.starts, [1])
    assert.equal(worker.ctx.get(serviceKey).generation, 1)

    shouldReject = true
    finish.resolve(undefined)
    assert.deepEqual(await reported, [failure])
    assert.deepEqual(worker.starts, [1])

    const retiring = worker.next('closed')
    await worker.publish(3)
    assert.deepEqual(await retiring, [1])
    assert.equal(worker.ctx.get(serviceKey).generation, 3)
  } finally {
    finish.resolve(undefined)
  }
})

test('requires a ready candidate to pass publication preparation before changing the service', { timeout: 5_000 }, async t => {
  const failure = new Error('candidate routes conflict')
  const prepared = /** @type {number[]} */ ([])
  const worker = await startConnection(t, undefined, undefined, {
    preparePublish(value) {
      const { generation, open } = /** @type {{ generation: number, open: boolean }} */ (value)
      assert.equal(open, true)
      prepared.push(generation)
      if (generation === 2) throw failure
    },
  })
  const old = worker.ctx.get(serviceKey)
  const published = deferred()
  worker.ctx.on('internal/service', (key, value) => {
    if (key === serviceKey && value?.generation === 2) published.resolve(undefined)
  })

  const rejected = worker.next('failure')
  await worker.publish(2)
  const error = await Promise.race([
    rejected,
    published.promise.then(() => assert.fail('Published a candidate without preparing it')),
  ])
  assert.deepEqual(error, [failure])
  assert.equal(worker.ctx.get(serviceKey), old)
  assert.equal(old.open, true)
  assert.deepEqual(worker.closed, [2])
  assert.deepEqual(prepared, [1, 2])
})

test('rejects asynchronous publication preparation and keeps the current provider', { timeout: 5_000 }, async t => {
  const worker = await startConnection(t, undefined, undefined, {
    // @ts-expect-error JavaScript callers may return an unsupported Promise.
    preparePublish(value) {
      if (/** @type {{ generation: number }} */ (value).generation === 2) {
        return Promise.reject(new Error('asynchronous candidate preparation'))
      }
    },
  })
  const old = worker.ctx.get(serviceKey)

  const diagnosed = worker.next('failure')
  await worker.publish(2)
  const [error] = await diagnosed
  assert.match(String(error), /preparePublish must return synchronously/)
  assert.equal(worker.ctx.get(serviceKey), old)
  assert.equal(old.open, true)
  assert.deepEqual(worker.closed, [2])
})

test('rejects thenable publication preparation before replacing the current provider', { timeout: 5_000 }, async t => {
  let observed = false
  const worker = await startConnection(t, undefined, undefined, {
    // @ts-expect-error JavaScript callers may return an unsupported thenable.
    preparePublish(value) {
      if (/** @type {{ generation: number }} */ (value).generation === 2) {
        return {
          /** @param {unknown} _resolve @param {(reason: Error) => void} reject */
          then(_resolve, reject) {
            observed = true
            reject(new Error('thenable candidate preparation failed'))
          },
        }
      }
    },
  })
  const old = worker.ctx.get(serviceKey)
  const published = deferred()
  worker.ctx.on('internal/service', (key, value) => {
    if (key === serviceKey && value?.generation === 2) published.resolve(undefined)
  })

  const diagnosed = worker.next('failure')
  await worker.publish(2)
  const [error] = await Promise.race([
    diagnosed,
    published.promise.then(() => assert.fail('Published a candidate before its preparation settled')),
  ])
  assert.match(String(error), /preparePublish must return synchronously/)
  assert.equal(observed, true)
  assert.equal(worker.ctx.get(serviceKey), old)
  assert.deepEqual(worker.closed, [2])
})

test('reports and observes an asynchronous drain notification during updates and shutdown', { timeout: 5_000 }, async t => {
  // @ts-expect-error JavaScript callers may return an unsupported Promise.
  const worker = await startConnection(t, undefined, async () => { throw new Error('asynchronous drain failed') })
  const hotUpdate = worker.next('failure')
  await worker.publish(2)
  assert.match(String((await hotUpdate)[0]), /beginDrain must return synchronously/)
  assert.equal(worker.ctx.get(serviceKey).generation, 2)
  assert.deepEqual(worker.closed, [1])

  const shutdown = worker.next('failure')
  await worker.retire()
  assert.match(String((await shutdown)[0]), /beginDrain must return synchronously/)
  assert.deepEqual(worker.closed, [1, 2])
})

test('keeps the retired provider open for remaining work and cancels that wait on shutdown', { timeout: 5_000 }, async t => {
  const waiting = deferred()
  const work = deferred()
  const worker = await startConnection(t, undefined, undefined, {
    async waitForDrain(value, signal) {
      waiting.resolve({ value, signal })
      await waitForSignal(work.promise, signal)
    },
  })
  const old = worker.ctx.get(serviceKey)

  const closed = worker.next('closed')
  await worker.publish(2)
  const { value, signal } = /** @type {{ value: unknown, signal: AbortSignal }} */ (await Promise.race([
    waiting.promise,
    closed.then(() => assert.fail('Closed the old provider before waiting for its work')),
  ]))
  assert.equal(value, old)
  assert.equal(old.open, true)
  assert.deepEqual(worker.ctx.get(serviceKey), { generation: 2, open: true })
  await worker.publish(3)
  assert.deepEqual(worker.starts, [1, 2])

  await worker.stop()
  assert.equal(signal.aborted, true)
  assert.deepEqual(worker.closed.toSorted(), [1, 2])
  assert.deepEqual(worker.starts, [1, 2])
})

test('publishes a ready replacement while consumers clean up on the old connection', { timeout: 5_000 }, async t => {
  const worker = await startConnection(t)
  const old = worker.ctx.get(serviceKey)
  const enteredCleanup = deferred()
  const finishCleanup = deferred()
  const completedCleanup = deferred()
  const rebound = deferred()
  const consumer = worker.ctx.plugin({
    inject: [serviceKey],
    /** @param {Context} child */
    apply(child) {
      // Dynamic Context access is intentional. It must stay pinned to the consumer's current activation.
      const read = () => Reflect.get(child, serviceKey)
      if (read().generation !== 1) return rebound.resolve(read())
      child.effect(() => async () => {
        enteredCleanup.resolve({ value: read(), open: read().open })
        await finishCleanup.promise
        completedCleanup.resolve({ value: read(), open: read().open })
      })
    },
  })
  await consumer.await()

  try {
    await worker.publish(2)
    const replacement = await waitForSignal(Promise.race([
      enteredCleanup.promise.then(cleanup => {
        assert.deepEqual(cleanup, { value: old, open: true })
        return worker.ctx.get(serviceKey)
      }),
      rebound.promise.then(() => assert.fail('Consumer rebound before old cleanup finished')),
    ]), t.signal)
    assert.notEqual(replacement, old)
    assert.deepEqual(replacement, { generation: 2, open: true })
    assert.deepEqual(worker.closed, [])

    const oldClosed = worker.next('closed')
    finishCleanup.resolve(undefined)
    const [cleanup, newValue, closed] = await waitForSignal(Promise.all([
      completedCleanup.promise, rebound.promise, oldClosed,
    ]), t.signal)
    assert.deepEqual(cleanup, { value: old, open: true })
    assert.equal(newValue, replacement)
    assert.deepEqual(closed, [1])
    assert.equal(old.open, false)
    assert.deepEqual(worker.closed, [1])
    await worker.stop()
    assert.equal(replacement.open, false)
    assert.deepEqual(worker.closed, [1, 2])
  } finally {
    finishCleanup.resolve(undefined)
  }
})

test('stopping cancels a connecting candidate and drops the queued snapshot', { timeout: 5_000 }, async t => {
  const candidateCancelled = deferred()
  const finishCandidate = deferred()
  const worker = await startConnection(t, async (generation, signal) => {
    if (generation !== 2) return
    signal.addEventListener('abort', () => candidateCancelled.resolve(undefined), { once: true })
    await finishCandidate.promise
  })

  try {
    const connecting = worker.next('connecting')
    const watchClosed = worker.next('watchClosed')
    await worker.publish(2)
    assert.deepEqual(await connecting, [2])
    await worker.publish(3)
    assert.deepEqual(worker.starts, [1, 2])
    let stopped = false
    const stopping = worker.stop().then(() => { stopped = true })
    await waitForSignal(candidateCancelled.promise, t.signal)
    assert.equal(stopped, false)
    finishCandidate.resolve(undefined)
    await Promise.all([stopping, watchClosed])
    assert.deepEqual(worker.starts, [1, 2])
    assert.deepEqual(worker.closed.toSorted(), [1, 2])
    assert.equal(worker.ctx.get(serviceKey), undefined)
  } finally {
    finishCandidate.resolve(undefined)
  }
})

test('stopping during handoff waits for consumers of both the old and replacement connections', {
  timeout: 5_000,
}, async t => {
  const worker = await startConnection(t)
  const old = worker.ctx.get(serviceKey)
  const oldCleaning = deferred()
  const replacementCleaning = deferred()
  const oldCleaned = deferred()
  const replacementCleaned = deferred()
  const finishOld = deferred()
  const finishReplacement = deferred()

  const first = worker.ctx.plugin({
    inject: [serviceKey],
    /** @param {Context} child */
    apply(child) {
      child.effect(() => async () => {
        oldCleaning.resolve(undefined)
        await finishOld.promise
        const value = Reflect.get(child, serviceKey)
        oldCleaned.resolve({ value, open: value.open })
      })
    },
  })
  await first.await()

  try {
    await worker.publish(2)
    await waitForSignal(oldCleaning.promise, t.signal)
    const replacement = worker.ctx.get(serviceKey)
    assert.deepEqual(replacement, { generation: 2, open: true })
    await worker.ctx.plugin({
      inject: [serviceKey],
      /** @param {Context} child */
      apply(child) {
        assert.equal(Reflect.get(child, serviceKey), replacement)
        child.effect(() => async () => {
          replacementCleaning.resolve(undefined)
          await finishReplacement.promise
          const value = Reflect.get(child, serviceKey)
          replacementCleaned.resolve({ value, open: value.open })
        })
      },
    }).await()

    const watchClosed = worker.next('watchClosed')
    let stopped = false
    const stopping = worker.stop().then(() => { stopped = true })
    await waitForSignal(replacementCleaning.promise, t.signal)
    assert.equal(stopped, false)
    assert.equal(old.open, true)
    assert.equal(replacement.open, true)
    finishOld.resolve(undefined)
    finishReplacement.resolve(undefined)
    const [oldCleanup, replacementCleanup] = await waitForSignal(Promise.all([
      oldCleaned.promise, replacementCleaned.promise,
    ]), t.signal)
    assert.deepEqual(oldCleanup, { value: old, open: true })
    assert.deepEqual(replacementCleanup, { value: replacement, open: true })
    await Promise.all([stopping, watchClosed])
    assert.deepEqual(worker.closed.toSorted(), [1, 2])
    assert.equal(worker.ctx.get(serviceKey), undefined)
  } finally {
    finishOld.resolve(undefined)
    finishReplacement.resolve(undefined)
  }
})

test('stopping from the withdrawal notification prevents publication of the candidate', { timeout: 5_000 }, async t => {
  const worker = await startConnection(t)
  const stopStarted = deferred()
  const watchClosed = worker.next('watchClosed')
  const published = /** @type {number[]} */ ([])
  let stopping = false
  worker.ctx.on('internal/service', (key, value) => {
    if (key !== serviceKey) return
    if (value !== undefined) {
      published.push(value.generation)
    } else if (!stopping) {
      stopping = true
      void worker.stop()
      stopStarted.resolve(undefined)
    }
  })

  await worker.publish(2)
  await waitForSignal(stopStarted.promise, t.signal)
  await Promise.all([worker.stop(), watchClosed])
  assert.deepEqual(worker.starts, [1, 2])
  assert.deepEqual(published, [])
  assert.deepEqual(worker.closed.toSorted(), [1, 2])
  assert.equal(worker.ctx.get(serviceKey), undefined)
})

test('keeps native options returned by the parser when starting and switching', { timeout: 5_000 }, async t => {
  const { ctx, events, received, next } = await openWatch(t, path, 1)
  class Credential {
    #prefix = 'connection'
    prefix() { return this.#prefix }
  }
  const credential = new Credential()
  const label = (/** @type {number} */ generation) => credential.prefix() + '-' + generation
  const settings = { flags: ['app'], token: undefined }
  const plugin = switchWithConfig({
    /** @param {Context} child @param {{ generation: number, credential: Credential, label: typeof label,
     * settings: typeof settings, alias: typeof settings }} options */
    apply(child, options) {
      assert.equal(options.credential, credential)
      assert.equal(options.label, label)
      assert.equal(options.settings, options.alias)
      assert.deepEqual(options.settings, settings)
      options.settings.flags.push('driver')
      child.provide(serviceKey, { generation: options.generation, name: options.label(options.generation) })
    },
  }, {
    serviceKey,
    subscriptions: [{ namespace, paths: [path] }],
    parse(snapshot) {
      const generation = readConfigValue(snapshot, namespace, path)
      if (typeof generation !== 'number') throw new TypeError('Expected connection generation')
      return { generation, credential, label, settings, alias: settings }
    },
  })
  await ctx.plugin(plugin).await()
  assert.deepEqual(ctx.get(serviceKey), { generation: 1, name: 'connection-1' })

  const switched = next('switched')
  ctx.on('internal/service', (key, value) => {
    if (key === serviceKey && value?.generation === 2) events.emit('switched', value)
  })
  received.emit('publish', 2)
  assert.deepEqual(await switched, [{ generation: 2, name: 'connection-2' }])
  assert.deepEqual(settings, { flags: ['app'], token: undefined })
})

test('merges code overrides and switches only when the effective options change', { timeout: 5_000 }, async t => {
  const optionPath = ['options']
  const location = { namespace, paths: [optionPath] }
  const initial = {
    port: 7011,
    timeout: 30,
    endpoint: { host: 'remote', timeout: 10, tls: { enabled: true, name: 'remote' } },
    nodes: ['remote-a', 'remote-b'],
  }
  const { ctx, events, received, next } = await openWatch(t, optionPath, initial)

  class Credential {}
  const credential = new Credential()
  const retryStrategy = (/** @type {number} */ attempt) => attempt * 10

  /**
   * @typedef {{
   *   port: number,
   *   timeout?: number,
   *   endpoint?: { host?: string, timeout?: number, tls?: { enabled?: boolean, name?: string } },
   *   nodes?: string[],
   *   localOptions?: { tag?: string },
   *   credential?: Credential,
   *   retryStrategy?: (attempt: number) => number,
   * }} Options
   */
  const overrides = {
    timeout: undefined,
    endpoint: { host: undefined, timeout: 12, tls: { name: 'local' } },
    nodes: ['local-a'],
    localOptions: { tag: 'local' },
    credential,
    retryStrategy,
  }
  const starts = /** @type {Options[]} */ ([])
  const validated = /** @type {unknown[]} */ ([])
  const failures = /** @type {unknown[]} */ ([])
  events.on('failure', error => failures.push(error))
  const plugin = switchWithConfig({
    /** @param {Context} child @param {Options} options */
    apply(child, options) {
      const connection = { ...options, nodes: options.nodes?.slice(), localOptions: { ...options.localOptions } }
      starts.push(connection)
      child.provide(serviceKey, connection)
      options.nodes?.push('driver')
      if (options.localOptions) options.localOptions.tag = 'driver'
    },
  }, {
    serviceKey,
    subscriptions: [location],
    parse(snapshot) {
      const options = readConfigOptions(snapshot, location)
      events.emit('optionsRead')
      return options
    },
    resolveOptions(options) {
      const { endpoint, port } = options
      if (typeof port !== 'number') throw new TypeError('port must be a number')
      if (!endpoint || typeof endpoint !== 'object' || typeof Reflect.get(endpoint, 'timeout') !== 'number') {
        throw new TypeError('endpoint.timeout must be a number')
      }
      return /** @type {Options} */ (options)
    },
    validateUpdate(options) {
      validated.push(options)
    },
  })
  await ctx.plugin(plugin, overrides).await()
  const expected = {
    port: 7011,
    timeout: 30,
    endpoint: { host: 'remote', timeout: 12, tls: { enabled: true, name: 'local' } },
    nodes: ['local-a'],
    localOptions: { tag: 'local' },
    credential,
    retryStrategy,
  }
  const original = ctx.get(serviceKey)
  assert.deepEqual(original, expected)
  assert.equal(original.credential, credential)
  assert.equal(original.retryStrategy, retryStrategy)
  assert.deepEqual(overrides.nodes, ['local-a'])
  assert.deepEqual(overrides.localOptions, { tag: 'local' })
  overrides.nodes.push('caller')
  overrides.localOptions.tag = 'caller'
  overrides.endpoint.tls.name = 'caller'

  const masked = {
    ...initial,
    endpoint: { ...initial.endpoint, timeout: 'masked invalid value', tls: { enabled: true, name: 'masked' } },
    nodes: ['masked'],
  }
  const parsed = next('optionsRead')
  received.emit('publish', masked)
  await parsed
  await setImmediate()
  assert.equal(ctx.get(serviceKey), original)
  assert.deepEqual(failures, [])
  assert.equal(starts.length, 1)

  const rejected = next('failure')
  received.emit('publish', { ...masked, port: 'invalid' })
  const [error] = await rejected
  assert.match(String(error), /port must be a number/)
  assert.equal(ctx.get(serviceKey), original)
  assert.equal(starts.length, 1)
  assert.deepEqual(validated, [])

  const changed = next('published')
  ctx.on('internal/service', (key, value) => {
    if (key === serviceKey && value?.port === 7012) events.emit('published', value)
  })
  received.emit('publish', { ...masked, port: 7012, timeout: 35 })
  const [replacement] = await changed
  assert.deepEqual(replacement, { ...expected, port: 7012, timeout: 35 })
  assert.equal(replacement.credential, credential)
  assert.equal(replacement.retryStrategy, retryStrategy)
  assert.equal(starts.length, 2)
  assert.equal(validated.length, 1)
  assert.equal(/** @type {Options} */ (validated[0]).port, 7012)
  assert.equal(/** @type {Options} */ (validated[0]).credential, credential)
})

test('keeps overrides separate when the same adapter is mounted twice', { timeout: 5_000 }, async t => {
  const optionPath = ['options']
  const location = { namespace, paths: [optionPath] }
  const { ctx, events, received, next } = await openWatch(t, optionPath, { generation: 1 })
  const plugin = switchWithConfig({
    /** @param {Context} child @param {{ generation: number, label: string }} options */
    apply(child, options) {
      child.provide(serviceKey, options)
    },
  }, {
    serviceKey,
    subscriptions: [location],
    parse: snapshot => readConfigOptions(snapshot, location),
    resolveOptions({ generation, label }) {
      if (typeof generation !== 'number' || typeof label !== 'string') throw new TypeError('Invalid options')
      return { generation, label }
    },
  })
  const first = ctx.isolate(serviceKey)
  const second = ctx.isolate(serviceKey)
  await Promise.all([
    first.plugin(plugin, { label: 'first' }).await(),
    second.plugin(plugin, { label: 'second' }).await(),
  ])
  assert.deepEqual(first.get(serviceKey), { generation: 1, label: 'first' })
  assert.deepEqual(second.get(serviceKey), { generation: 1, label: 'second' })

  first.on('internal/service', (key, value) => {
    if (key === serviceKey && value?.generation === 2) events.emit('first', value)
  })
  second.on('internal/service', (key, value) => {
    if (key === serviceKey && value?.generation === 2) events.emit('second', value)
  })
  const updated = Promise.all([next('first'), next('second')])
  received.emit('publish', { generation: 2 })
  assert.deepEqual(await updated, [[{ generation: 2, label: 'first' }], [{ generation: 2, label: 'second' }]])
})

test('hands merged options to a lifecycle that keeps its public service across updates', { timeout: 5_000 }, async t => {
  const optionPath = ['options']
  const location = { namespace, paths: [optionPath] }
  const { ctx, events, received, next, stop } = await openWatch(t, optionPath, { generation: 1, label: 'remote' })
  const listener = {}
  ctx.provide('ingressForConfigTest', listener)
  const lateFailure = new Error('failed to close the retired listener')
  const actions = /** @type {string[]} */ ([])
  const plugin = applyWithConfig({
    name: 'configured listener',
    inject: ['ingressForConfigTest'],
    subscriptions: [location],
    parse: snapshot => readConfigOptions(snapshot, location),
    resolveOptions({ generation, label }) {
      if (typeof generation !== 'number' || typeof label !== 'string') throw new TypeError('Invalid options')
      return { generation, label }
    },
    setup(child, { initial, onApplyConfig }) {
      assert.equal(Reflect.get(child, 'ingressForConfigTest'), listener)
      assert.deepEqual(initial, { generation: 1, label: 'local' })
      child.provide(serviceKey, listener)
      onApplyConfig({
        async applyConfig(candidate, { current, signal, commit }) {
          assert.equal(candidate.label, 'local')
          if (candidate.generation === 2) {
            assert.deepEqual(current, initial)
            commit()
            throw lateFailure
          }
          assert.deepEqual(current, { generation: 2, label: 'local' })
          events.emit('updating')
          try {
            await waitForSignal(new Promise(() => {}), signal)
          } finally {
            actions.push('cancelled')
          }
        },
        dispose() { actions.push('disposed') },
      })
    },
  })
  await ctx.plugin(plugin, { label: 'local' }).await()
  const reported = next('failure')
  received.emit('publish', { generation: 2, label: 'next' })
  assert.equal((await reported)[0], lateFailure)
  assert.equal(ctx.get(serviceKey), listener)

  const updating = next('updating')
  received.emit('publish', { generation: 3, label: 'next' })
  await updating
  const closed = next('watchClosed')
  await Promise.all([stop(), closed])
  assert.deepEqual(actions, ['cancelled', 'disposed'])
})

test('does not start an update when resolving its options retires the owner', { timeout: 5_000 }, async t => {
  const optionPath = ['options']
  const location = { namespace, paths: [optionPath] }
  const { ctx, received, next, stop } = await openWatch(t, optionPath, { generation: 1 })
  const applyConfig = t.mock.fn()
  const plugin = applyWithConfig({
    name: 'configured listener',
    subscriptions: [location],
    parse: snapshot => readConfigOptions(snapshot, location),
    resolveOptions({ generation }) {
      if (generation === 2) void stop()
      return generation
    },
    setup(_child, { onApplyConfig }) { onApplyConfig({ applyConfig }) },
  })
  await ctx.plugin(plugin).await()
  const closed = next('watchClosed')
  received.emit('publish', { generation: 2 })
  await closed
  await stop()
  assert.equal(applyConfig.mock.callCount(), 0)
})
