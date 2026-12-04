import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { ioredis } from '@ainess/ioredis'
import { caches } from '@ainess/ioredis/cache'
import { Context } from '@deepseek-ai/cordis'
import { Redis } from 'ioredis'
import { testRedisCaches } from './cache-primitives.js'
import { testRedisPrimitives, testRedisStringNumbers } from './primitives.js'

const hasRedisServer = process.platform !== 'win32'
  && spawnSync('redis-server', ['--version'], { stdio: 'ignore' }).status === 0

/** @param {string} directory @param {string} socket @param {string[]} [options] */
async function startRedis(directory, socket, options = []) {
  const server = spawn('redis-server', [
    '--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no', ...options,
  ], { cwd: directory, stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = new Promise((resolve) => server.once('close', resolve))
  await once(server, 'spawn')
  for await (const line of createInterface({ input: server.stdout })) {
    if (/ready to accept connections/i.test(line)) {
      return async () => {
        server.kill()
        await exited
      }
    }
  }
  throw new Error('redis-server exited before it was ready')
}

test('provider disposal cancels queued cache work without waiting for Redis to reconnect', {
  skip: !hasRedisServer && 'redis-server with Unix socket support is unavailable',
  timeout: 10_000,
}, async (t) => {
  const app = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'ainess-redis-cache-queue-'))
  const socket = join(directory, 'redis.sock')
  let stopRedis = await startRedis(directory, socket)
  t.after(async () => {
    await stopRedis()
    await rm(directory, { recursive: true, force: true })
  })
  const provider = await app.plugin(ioredis, {
    path: socket, maxRetriesPerRequest: null, retryStrategy: () => 500,
  }).await()
  const redis = app.ioredis
  assert.ok(redis instanceof Redis)
  t.after(async () => {
    redis.disconnect()
    await app.fiber.dispose()
  })

  const file = join(directory, 'queue.cache.mjs')
  await writeFile(file, `
    import { defineCache } from ${JSON.stringify(import.meta.resolve('@ainess/ioredis/cache'))}
    export default defineCache('queued', {
      key: id => id, ttlMs: 60_000, load: () => 'preserved',
    })
  `)
  /** @type {{ default: import('@ainess/ioredis/cache').CacheDefinition<'queued', string, string> }} */
  const { default: definition } = await import(pathToFileURL(file).href)
  await app.plugin(caches, { directory }).await()
  const handle = app.caches.resolve(definition)
  assert.equal(await handle.refresh('one'), 'preserved')
  const [key] = await redis.keys('cache:v1:*')
  assert.ok(key)
  await redis.save()

  const reconnecting = once(redis, 'reconnecting')
  await stopRedis()
  await reconnecting
  const reading = handle.get('one').catch(error => error)
  const invalidating = handle.invalidate('one').catch(error => error)
  const timeout = AbortSignal.timeout(750)
  try {
    await Promise.race([
      provider.dispose(),
      once(timeout, 'abort').then(() => { throw new Error('Provider disposal waited for Redis to reconnect') }),
    ])
    assert.ok(await reading instanceof Error)
    assert.ok(await invalidating instanceof Error)
    assert.equal(redis.status, 'end')
    assert.equal(app.get('ioredis', false), undefined)

    stopRedis = await startRedis(directory, socket)
    const fresh = new Redis({ path: socket })
    try {
      assert.equal(await fresh.get(key), '1:"preserved"')
      assert.deepEqual(await fresh.keys('lock:cache:*'), [])
    } finally {
      fresh.disconnect()
    }
  } finally {
    redis.disconnect()
  }
})

test('root disposal closes Redis if the connection drops during dependent cleanup', {
  skip: !hasRedisServer && 'redis-server with Unix socket support is unavailable',
  timeout: 10_000,
}, async (t) => {
  const app = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'ainess-redis-drain-'))
  const socket = join(directory, 'redis.sock')
  const stopRedis = await startRedis(directory, socket)
  await app.plugin(ioredis, { path: socket, maxRetriesPerRequest: null, retryStrategy: () => 500 }).await()
  const redis = app.ioredis
  assert.ok(redis instanceof Redis)
  t.after(async () => {
    redis.disconnect()
    await app.fiber.dispose()
    await stopRedis()
    await rm(directory, { recursive: true, force: true })
  })

  const cleanupStarted = new EventTarget()
  let finish = () => {}
  const gate = new Promise(resolve => { finish = () => resolve(undefined) })
  const cleanup = { result: /** @type {unknown} */ (undefined) }
  await app.plugin({
    inject: ['ioredis'],
    apply(ctx) {
      ctx.effect(() => async () => {
        cleanupStarted.dispatchEvent(new Event('start'))
        await gate
        cleanup.result = await ctx.ioredis.set('cleanup', 'complete').catch(error => error)
      })
    },
  }).await()

  const started = once(cleanupStarted, 'start', { signal: t.signal })
  const stopping = app.fiber.dispose()
  try {
    await started
    assert.equal(await redis.ping(), 'PONG')
    const disconnected = once(redis, 'close', { signal: t.signal })
    await stopRedis()
    await disconnected
    finish()
    const timeout = AbortSignal.timeout(750)
    await Promise.race([
      stopping,
      once(timeout, 'abort').then(() => { throw new Error('Root disposal waited for Redis to reconnect') }),
    ])
    assert.ok(cleanup.result instanceof Error)
    assert.equal(redis.status, 'end')
  } finally {
    finish()
    redis.disconnect()
    await stopping
  }
})

test('cache definitions and factories validate lease durations before using Redis', async (t) => {
  const { createRedisCache, defineCache } = await import('@ainess/ioredis/cache')
  const client = new Redis({ lazyConnect: true })
  t.after(() => client.disconnect())
  const options = {
    key: (/** @type {string} */ id) => id,
    ttlMs: 1,
    load: (/** @type {string} */ id) => id,
  }

  for (const ttlMs of [1, 2]) {
    const lock = { ttlMs }
    assert.throws(() => defineCache('shortLease', { ...options, lock }), /at least 3 milliseconds/)
    assert.throws(
      () => createRedisCache(client, { ...options, namespace: 'short-lease', lock }),
      /at least 3 milliseconds/,
    )
  }
  assert.doesNotThrow(() => defineCache('shortValue', { ...options, lock: { ttlMs: 3 } }))

  const maximum = 86_400_000
  const lock = { ttlMs: maximum + 1 }
  assert.throws(() => defineCache('longLease', { ...options, lock }), /at most 86400000 milliseconds/)
  assert.throws(
    () => createRedisCache(client, { ...options, namespace: 'long-lease', lock }),
    /at most 86400000 milliseconds/,
  )
  assert.doesNotThrow(() => createRedisCache(client, {
    ...options, namespace: 'long-value', ttlMs: maximum + 1, lock: { ttlMs: maximum },
  }))
})

test('withLock reports a command failure without using the contention retry budget', async (t) => {
  const { createRedisLock, LockAcquisitionError } = await import('@ainess/ioredis/lock')
  const client = new Redis({ lazyConnect: true, enableOfflineQueue: false })
  t.after(() => client.disconnect())
  const cause = new Error('Redis command rejected')
  const acquire = t.mock.method(client, 'eval', async () => { throw cause })
  t.mock.method(client, 'script', async () => 'fixture')
  t.mock.method(client, 'evalsha', async () => 0)
  const lock = createRedisLock(client, 'failed-lock', { ttlMs: 1_000, retryAttempts: 2, retryDelayMs: 1 })
  await assert.rejects(lock.withLock(() => assert.fail('Unexpected lock acquisition')), (error) => {
    assert.ok(error instanceof LockAcquisitionError)
    assert.equal(error.cause, cause)
    return true
  })
  assert.equal(acquire.mock.callCount(), 1)
})

test('withLock reports the attempted acquisitions when a command fails after contention', async t => {
  const { createRedisLock, LockAcquisitionError } = await import('@ainess/ioredis/lock')
  const client = new Redis({ lazyConnect: true, enableOfflineQueue: false })
  t.after(() => client.disconnect())
  const cause = new Error('Redis command rejected after contention')
  let attempts = 0
  t.mock.method(client, 'eval', async () => {
    if (++attempts === 1) return null
    throw cause
  })
  t.mock.method(client, 'call', async () => 0)
  const lock = createRedisLock(client, 'contended-lock', { ttlMs: 1000, retryAttempts: 3, retryDelayMs: 1 })
  await assert.rejects(lock.withLock(() => assert.fail('Unexpected lock acquisition')), error => {
    assert.ok(error instanceof LockAcquisitionError)
    assert.equal(error.cause, cause)
    assert.equal(error.attempts, 2)
    return true
  })
  assert.equal(attempts, 2)
})

test('a rate limiter dispatches and namespaces keys using a single read of the algorithm', async t => {
  const { createRedisRateLimiter } = await import('@ainess/ioredis/rate-limit')
  const client = new Redis({ lazyConnect: true, enableOfflineQueue: false })
  t.after(() => client.disconnect())
  const evaluate = t.mock.method(client, 'eval', async () => [1, 0, 101, 100])
  let reads = 0
  const limiter = createRedisRateLimiter(client, {
    name: 'prepared-policy', limit: 1, windowMs: 1000,
    get algorithm() {
      reads++
      return /** @type {const} */ ('sliding-window')
    },
  })
  assert.equal((await limiter.consume('fixture')).allowed, true)
  assert.equal(reads, 1)
  assert.equal(evaluate.mock.callCount(), 1)
  assert.match(String(evaluate.mock.calls[0].arguments[2]), /^rate-limit:sliding-window:/)
})

test('a short lease uses a positive minimum TTL for automatic renewal', async (t) => {
  const { createRedisLock } = await import('@ainess/ioredis/lock')
  const client = new Redis({ lazyConnect: true })
  t.after(() => client.disconnect())
  t.mock.method(performance, 'now', () => 1_000)
  t.mock.method(client, 'eval', async () => 'OK')
  let announceRenewal = () => {}
  const renewal = new Promise((resolve) => { announceRenewal = () => resolve(undefined) })
  let minimumTtl
  /**
   * @param {string} _digest
   * @param {number} _keyCount
   * @param {...(string | number | Buffer)} args
   */
  const scriptReply = async (_digest, _keyCount, ...args) => {
    if (args.length === 4) {
      minimumTtl = args[2]
      announceRenewal()
      return [1, 5]
    }
    assert.equal(args.length, 2)
    return 1
  }
  t.mock.method(client, 'evalsha', scriptReply)

  const lock = createRedisLock(client, 'short-lease', { ttlMs: 9 })
  const result = await lock.withLock(async ({ signal }) => {
    await Promise.race([renewal, once(signal, 'abort', { signal: AbortSignal.timeout(250) })])
    assert.equal(signal.aborted, false)
    return 'held'
  })
  assert.equal(result, 'held')
  assert.equal(minimumTtl, '1')
})

test('Redis is ready before injection, can reconnect, and closes after consumer cleanup', {
  skip: !hasRedisServer && 'redis-server with Unix socket support is unavailable',
  timeout: 10_000,
}, async (t) => {
  const app = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'ainess-redis-'))
  const socket = join(directory, 'redis.sock')
  const stopRedis = await startRedis(directory, socket)

  t.after(async () => {
    try {
      await app.fiber.dispose()
    } finally {
      await stopRedis()
      await rm(directory, { recursive: true, force: true })
    }
  })

  /** @type {string | null} */
  let valueAtStartup = null
  /** @type {string | null} */
  let valueAtDisposal = null
  const consumer = app.plugin({
    inject: ['ioredis'],
    async apply(ctx) {
      assert.equal(ctx.ioredis.status, 'ready')
      await ctx.ioredis.set('message', 'through Cordis')
      valueAtStartup = await ctx.ioredis.get('message')
      ctx.effect(() => async () => {
        valueAtDisposal = await ctx.ioredis.get('message')
      })
    },
  })
  await consumer.await()
  assert.equal(valueAtStartup, null)

  let retries = 0
  const provider = await app.plugin(ioredis, {
    path: socket,
    commandTimeout: 1_000,
    retryStrategy() {
      retries += 1
      return retries === 1 ? 0 : null
    },
  }).await()
  await consumer.await()
  const client = app.get('ioredis')
  assert.ok(client instanceof Redis)
  assert.equal(valueAtStartup, 'through Cordis')

  const reconnected = once(client, 'ready')
  client.stream.destroy()
  await reconnected
  assert.equal(retries, 1)
  assert.equal(await client.get('message'), 'through Cordis')

  await testRedisPrimitives(t, client)
  await testRedisCaches(t, client)
  await t.test('native stringNumbers on a standalone client', async (subtest) => {
    const numbers = client.duplicate({ lazyConnect: true, stringNumbers: true })
    subtest.after(() => numbers.disconnect())
    await numbers.connect()
    await testRedisStringNumbers(subtest, numbers)
  })

  await provider.dispose()
  assert.equal(valueAtDisposal, 'through Cordis')
  assert.equal(client.status, 'end')
  assert.equal(app.get('ioredis', false), undefined)
})

/** @param {import('node:test').TestContext} t */
async function listen(t) {
  const server = createServer()
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    if (server.listening) {
      server.close()
      await once(server, 'close')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { server, port: address.port }
}

test('a failed initial connection never schedules a retry or publishes the service', async (t) => {
  const { server, port } = await listen(t)
  const app = new Context()
  t.after(() => app.fiber.dispose())

  let retries = 0
  const accepted = once(server, 'connection')
  const provider = app.plugin(ioredis, {
    host: '127.0.0.1',
    port,
    retryStrategy() {
      retries += 1
      return retries === 1 ? 100 : null
    },
    disconnectTimeout: 50,
  })

  const [socket] = await accepted
  await once(socket, 'data')
  socket.end()
  await assert.rejects(provider.await(), { message: 'Connection is closed.' })
  assert.equal(retries, 0)
  assert.equal(app.get('ioredis', false), undefined)
})

test('initial Sentinel discovery rejects when all endpoints are unreachable without retrying', async t => {
  const { server, port } = await listen(t)
  await new Promise(resolve => server.close(resolve))
  const app = new Context()
  t.after(() => app.fiber.dispose())

  let retries = 0
  const provider = app.plugin(ioredis, {
    sentinels: [{ host: '127.0.0.1', port }],
    name: 'unavailable',
    connectTimeout: 250,
    sentinelRetryStrategy() { return ++retries === 1 ? 25 : null },
  })

  await assert.rejects(provider.await(), /All sentinels are unreachable/)
  assert.equal(retries, 0)
  assert.equal(app.get('ioredis', false), undefined)
})

test('failed Redis authentication reaches startup and the corrected provider can connect', {
  skip: !hasRedisServer && 'redis-server with Unix socket support is unavailable',
  timeout: 5_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-redis-auth-'))
  const socket = join(directory, 'redis.sock')
  const app = new Context()
  /** @type {(() => Promise<void>) | undefined} */
  let stop
  t.after(async () => {
    await app.fiber.dispose()
    await stop?.()
    await rm(directory, { recursive: true, force: true })
  })
  stop = await startRedis(directory, socket, ['--requirepass', 'fixture-password'])

  const failed = app.plugin(ioredis, { path: socket, password: 'incorrect' })
  await assert.rejects(failed.await(), /WRONGPASS/)
  assert.equal(app.get('ioredis', false), undefined)

  await app.plugin(ioredis, { path: socket, password: 'fixture-password' }).await()
  assert.equal(await app.ioredis.ping(), 'PONG')
})

test('disposing after a failed Redis handshake still reports the observed authentication error', {
  skip: !hasRedisServer && 'redis-server with Unix socket support is unavailable',
  timeout: 5_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-redis-auth-retire-'))
  const socket = join(directory, 'redis.sock')
  const app = new Context()
  const stop = await startRedis(directory, socket, ['--requirepass', 'fixture-password'])
  t.after(async () => {
    await app.fiber.dispose()
    await stop()
    await rm(directory, { recursive: true, force: true })
  })
  const reported = t.mock.method(app.logger, 'error', () => {})
  const connect = Redis.prototype.connect
  /** @type {Error | undefined} */
  let observed
  /** @type {Promise<void> | undefined} */
  let retirement
  t.mock.method(Redis.prototype, 'connect', /** @this {Redis} */ async function () {
    this.once('error', error => { observed = error })
    try {
      await Reflect.apply(connect, this, [])
    } catch (error) {
      retirement = provider.dispose()
      throw error
    }
  })
  const provider = app.plugin(ioredis, { path: socket, password: 'incorrect', retryStrategy: null })
  await provider.await()
  await retirement
  assert.match(observed?.message ?? '', /WRONGPASS/)
  assert.deepEqual(reported.mock.calls.map(call => call.arguments), [[observed]])
})

test('disposing during the Redis handshake closes the socket without waiting for a reply', {
  timeout: 2_000,
}, async (t) => {
  const { server, port } = await listen(t)
  const app = new Context()
  t.after(() => app.fiber.dispose())

  const accepted = once(server, 'connection')
  const provider = app.plugin(ioredis, { host: '127.0.0.1', port, retryStrategy: null })
  const [socket] = await accepted
  await once(socket, 'data')
  const closed = once(socket, 'close')

  assert.equal(app.get('ioredis'), undefined)
  await provider.dispose()
  await closed
  assert.equal(app.get('ioredis', false), undefined)
})

test('updating a parent replaces Redis while the old readiness check is still pending', {
  timeout: 4_000,
}, async (t) => {
  const { server, port } = await listen(t)
  const app = new Context()
  t.after(() => app.fiber.dispose())

  const accepted = once(server, 'connection')
  const parent = app.plugin(async (ctx, { enableReadyCheck }) => {
    await ctx.plugin(ioredis, {
      host: '127.0.0.1', port, enableReadyCheck, protocol: 2, disableClientInfo: true, retryStrategy: null,
    }).await()
  }, { enableReadyCheck: true })
  const [socket] = await accepted
  await once(socket, 'data')

  const closed = once(socket, 'close', { signal: AbortSignal.timeout(1_500) })
  await Promise.all([parent.update({ enableReadyCheck: false }, true), closed])
  assert.equal(app.ioredis.status, 'ready')
})

test('disposing immediately after mounting does not report a startup failure', async (t) => {
  const { port } = await listen(t)
  const app = new Context()
  t.after(() => app.fiber.dispose())

  let errors = 0
  app.logger.exporter({
    export(message) {
      if (message.type === 'error') errors += 1
    },
  })

  const provider = app.plugin(ioredis, { host: '127.0.0.1', port })
  await Promise.resolve()
  await provider.dispose()
  await provider.await()
  assert.equal(errors, 0)
  assert.equal(app.get('ioredis', false), undefined)
})
