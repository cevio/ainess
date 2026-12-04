import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { caches, defineCache } from '@ainess/ioredis/cache'
import { LockAcquisitionError } from '@ainess/ioredis/lock'
import { waitForSignal } from '@ainess/runtime/abort'
import { Context } from '@deepseek-ai/cordis'
import { Redis } from 'ioredis'
import { copyInstallation } from '../../runtime/test/copy-installation.js'

const cacheModule = JSON.stringify(import.meta.resolve('@ainess/ioredis/cache'))

/** @param {import('node:test').TestContext} t */
async function createHarness(t) {
  const app = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'ainess-cache-directory-'))
  const redis = new Redis({
    path: join(directory, 'unused.sock'), lazyConnect: true, enableOfflineQueue: false, retryStrategy: null,
  })
  const connect = t.mock.method(redis, 'connect', async () => {
    throw new Error('Cache directory tests must never open a Redis connection')
  })
  const get = t.mock.method(redis, 'get', async () => null)
  t.mock.method(redis, 'eval', async (/** @type {string} */ _script, /** @type {number} */ keyCount) => {
    if (keyCount === 1) return 'OK'
    assert.equal(keyCount, 2)
    return 1
  })
  /**
   * @param {string} _digest
   * @param {number} keyCount
   * @param {...(string | number | Buffer)} args
   */
  const leaseScriptReply = async (_digest, keyCount, ...args) => {
    assert.equal(keyCount, 1)
    if (args.length === 4) return [1, Number(args[3])]
    assert.equal(args.length, 2)
    return 1
  }
  t.mock.method(redis, 'evalsha', leaseScriptReply)
  t.after(async () => {
    try {
      await app.fiber.dispose()
    } finally {
      redis.disconnect()
      await rm(directory, { recursive: true, force: true })
      assert.equal(connect.mock.callCount(), 0, 'directory tests must never try to connect to Redis')
    }
  })
  await app.plugin((ctx) => { ctx.provide('ioredis', redis) }).await()
  await writeFile(join(directory, 'package.json'), '{"type":"module"}')
  return { app, directory, redis, get }
}

/** @param {string} name @param {string} [from] */
function simpleDefinition(name, from = cacheModule) {
  return `
    import { defineCache } from ${from}
    export default defineCache(${JSON.stringify(name)}, {
      key: id => id, ttlMs: 1000, load: id => id,
    })
  `
}

test('loads a cache defined by a separate installation', async t => {
  const { app, directory } = await createHarness(t)
  const copy = await copyInstallation(t, new URL('../', import.meta.url))
  const entry = new URL('cache.js', copy).href
  const { defineCache: copiedFactory } = await import(entry)
  assert.notEqual(copiedFactory, defineCache)
  const file = join(directory, 'copied.cache.mjs')
  await writeFile(file, simpleDefinition('copied', JSON.stringify(entry)))
  /** @type {{ default: import('@ainess/ioredis/cache').CacheDefinition<'copied', string, string> }} */
  const { default: definition } = await import(pathToFileURL(file).href)
  const owner = await app.plugin(caches, { directory }).await()
  const handle = app.caches.resolve(definition)
  assert.equal(await handle.read('ready'), 'ready')
  await owner.dispose()
  await assert.rejects(handle.read('stopped'), /inactive/)
})

test('discovers compiled cache files and activates entries as their own dependencies become ready', async (t) => {
  const { app, directory, redis, get } = await createHarness(t)
  await mkdir(join(directory, 'nested'))
  const fastFile = join(directory, 'first.cache.js')
  const slowFile = join(directory, 'nested', 'second.cache.mjs')
  await writeFile(fastFile, simpleDefinition('fast'))
  await writeFile(slowFile, `
    import { defineCache } from ${cacheModule}
    export default defineCache('inventory', {
      key: id => id,
      ttlMs: 1000,
      inject: ['cacheDirectorySource'],
      load: (id, { cacheDirectorySource }, signal) => cacheDirectorySource(id, signal),
    })
  `)
  await writeFile(join(directory, 'ignore.mjs'), 'throw new Error("unexpected suffix")')
  const { default: fast } = await import(pathToFileURL(fastFile).href)
  /** @type {{ default: import('@ainess/ioredis/cache').CacheDefinition<'inventory', string, string> }} */
  const { default: inventory } = await import(pathToFileURL(slowFile).href)
  const installed = await app.plugin(caches, { directory: pathToFileURL(directory) }).await()

  assert.equal(get.mock.callCount(), 0)
  assert.equal(inventory.serviceKey, 'caches.inventory')
  assert.equal(await app.caches.resolve(fast).read('ready'), 'ready')
  assert.throws(() => app.caches.resolve(inventory), /inactive|not ready/i)
  const other = defineCache('fast', { key: (/** @type {string} */ id) => id, ttlMs: 1000, load: id => id })
  assert.throws(() => app.caches.resolve(other), /not registered|different definition/i)

  /** @type {import('@ainess/ioredis/cache').RedisCache<string, string>[]} */
  const handles = []
  const consumer = app.plugin({
    inject: ['caches', inventory.serviceKey],
    apply(ctx) {
      handles.push(ctx.caches.resolve(inventory))
    },
  })
  await consumer.await()
  assert.equal(handles.length, 0)
  const load = t.mock.fn((/** @type {string} */ id, /** @type {AbortSignal} */ signal) => {
    assert.equal(signal.aborted, false)
    return `item:${id}`
  })
  const source = await app.plugin((ctx) => { ctx.provide('cacheDirectorySource', load) }).await()
  await consumer.await()
  assert.equal(load.mock.callCount(), 0)
  assert.equal(handles.length, 1)
  const [previous] = handles
  assert.equal(await previous.read('42'), 'item:42')
  await source.dispose()
  await assert.rejects(previous.read('42'), /inactive|not ready/i)
  assert.throws(() => app.caches.resolve(inventory), /inactive|not ready/i)
  await installed.dispose()
  assert.equal(app.get('caches.fast', false), undefined)
  assert.equal(app.ioredis, redis)
})

test('checks all definitions and declared names before publishing cache services', async (t) => {
  const { app, directory } = await createHarness(t)
  const first = join(directory, 'a.cache.mjs')
  const malformed = join(directory, 'bad.cache.mjs')
  const duplicate = join(directory, 'duplicate.cache.mjs')
  await writeFile(first, simpleDefinition('inventory'))
  await writeFile(malformed, 'export default { name: "inventory" }')
  const invalid = app.plugin(caches, { directory })
  await assert.rejects(invalid.await(), /bad\.cache\.mjs.*defineCache/)
  assert.equal(app.get('caches.inventory', false), undefined)
  await invalid.dispose()
  await rm(malformed)

  await writeFile(duplicate, simpleDefinition('inventory'))
  const repeated = app.plugin(caches, { directory })
  await assert.rejects(repeated.await(), /inventory.*a\.cache\.mjs.*duplicate\.cache\.mjs/)
  assert.equal(app.get('caches.inventory', false), undefined)
  assert.equal(app.get('caches', false), undefined)
})

test('a conflicting cache registration leaves prior services and publishes no new directory', async (t) => {
  const { app, directory } = await createHarness(t)
  await writeFile(join(directory, 'a.cache.mjs'), simpleDefinition('first'))
  await writeFile(join(directory, 'b.cache.mjs'), simpleDefinition('existing'))
  const existing = {}
  await app.plugin((ctx) => { ctx.provide('caches.existing', existing) }).await()
  const installed = app.plugin(caches, { directory })

  await assert.rejects(installed.await(), /b\.cache\.mjs.*caches\.existing/)
  assert.equal(app.get('caches', false), undefined)
  assert.equal(app.get('caches.first', false), undefined)
  assert.equal(app.get('caches.existing'), existing)
})

test('an undefined-valued service reserves its name even while a cache awaits dependencies', async (t) => {
  const { app, directory } = await createHarness(t)
  await writeFile(join(directory, 'waiting.cache.mjs'), `
    import { defineCache } from ${cacheModule}
    export default defineCache('waiting', {
      key: id => id,
      ttlMs: 1000,
      inject: ['cacheDirectorySource'],
      load: id => id,
    })
  `)
  await app.plugin((ctx) => { ctx.provide('caches.waiting', undefined) }).await()
  const installed = app.plugin(caches, { directory })

  await assert.rejects(installed.await(), /waiting\.cache\.mjs.*caches\.waiting/)
  assert.equal(app.get('caches', false), undefined)
})

test('a competing directory cannot expose a new cache through the existing registry', async (t) => {
  const { app, directory } = await createHarness(t)
  await writeFile(join(directory, 'original.cache.mjs'), simpleDefinition('original'))
  await app.plugin(caches, { directory }).await()
  const otherDirectory = join(directory, 'other')
  await mkdir(otherDirectory)
  await writeFile(join(otherDirectory, 'extra.cache.mjs'), simpleDefinition('extra'))
  const apply = t.mock.fn()
  const consumer = app.plugin({ inject: ['caches', 'caches.extra'], apply })
  const competing = app.plugin(caches, { directory: otherDirectory })

  await assert.rejects(competing.await(), /service "caches" has been registered/)
  await consumer.await()
  assert.equal(apply.mock.callCount(), 0)
  assert.equal(app.get('caches.extra', false), undefined)
  assert.ok(app.get('caches.original'))
})

test('reports an independent directory failure during disposal', async (t) => {
  const { app } = await createHarness(t)
  const cause = new Error('Directory options failed independently of disposal')
  const outcome = new Promise((resolve) => app.plugin({
    inject: ['ioredis'],
    async apply(ctx) {
      try {
        await caches.apply(ctx, {
          /** @returns {never} */
          get directory() {
            void ctx.fiber.dispose()
            throw cause
          },
        })
        resolve(undefined)
      } catch (error) {
        resolve(error)
      }
    },
  }))
  assert.equal(await outcome, cause)
})

test('disposing a directory during import skips later modules', { timeout: 5000 }, async (t) => {
  const { app, directory } = await createHarness(t)
  const gateKey = `ainess-cache-directory:${directory}`
  const gate = new EventEmitter()
  const later = t.mock.fn()
  gate.on('later', later)
  Reflect.set(globalThis, gateKey, gate)

  try {
    await writeFile(join(directory, 'a.cache.mjs'), `
      const gate = Reflect.get(globalThis, ${JSON.stringify(gateKey)})
      await new Promise(resolve => {
        gate.once('continue', resolve)
        gate.emit('importing')
      })
      ${simpleDefinition('first')}
    `)
    await writeFile(join(directory, 'b.cache.mjs'), `
      Reflect.get(globalThis, ${JSON.stringify(gateKey)}).emit('later')
      ${simpleDefinition('second')}
    `)
    const importing = once(gate, 'importing', { signal: AbortSignal.timeout(3000) })
    const installed = app.plugin(caches, { directory })
    await importing
    const stopping = installed.dispose()
    gate.emit('continue')
    await stopping
    assert.equal(later.mock.callCount(), 0)
    assert.equal(app.get('caches.first', false), undefined)
  } finally {
    gate.emit('continue')
    Reflect.deleteProperty(globalThis, gateKey)
  }
})

test('updates the cache directory while the superseded definition still evaluates', {
  timeout: 5_000,
}, async (t) => {
  const { app, directory } = await createHarness(t)
  const before = join(directory, 'before')
  const after = join(directory, 'after')
  await Promise.all([mkdir(before), mkdir(after)])
  const gate = new EventEmitter()
  const key = `ainess-cache-directory:update:${directory}`
  Reflect.set(globalThis, key, gate)
  const later = t.mock.fn()
  gate.on('later-import', later)
  try {
    await writeFile(join(before, 'a.cache.mjs'), `const gate = Reflect.get(globalThis, ${JSON.stringify(key)})
      await new Promise(resolve => {
        gate.once('continue', resolve)
        gate.emit('importing')
      })
      ${simpleDefinition('original')}`)
    await writeFile(join(before, 'b.cache.mjs'), `Reflect.get(globalThis, ${JSON.stringify(key)}).emit('later-import')
      ${simpleDefinition('later')}`)
    const file = join(after, 'new.cache.mjs')
    await writeFile(file, simpleDefinition('replacement'))

    const importing = once(gate, 'importing', { signal: t.signal })
    const installed = app.plugin(caches, { directory: before })
    await importing
    const updating = Promise.resolve(installed.update({ directory: after }, true))
    try {
      await waitForSignal(updating.then(() => installed.await()), AbortSignal.timeout(1_000))
      const { default: current } = await import(pathToFileURL(file).href)
      assert.equal(await app.caches.resolve(current).read('ready'), 'ready')
    } finally {
      const evaluation = import(pathToFileURL(join(before, 'a.cache.mjs')).href)
      gate.emit('continue')
      await Promise.all([updating.catch(() => {}), evaluation])
    }
    assert.equal(later.mock.callCount(), 0)
    assert.equal(app.get('caches.original', false), undefined)
    assert.ok(app.get('caches.replacement', false))
  } finally {
    Reflect.deleteProperty(globalThis, key)
  }
})

test('directory disposal aborts and drains in-flight loaders before retiring handles', { timeout: 5000 }, async (t) => {
  const { app, directory } = await createHarness(t)
  const file = join(directory, 'blocking.cache.mjs')
  await writeFile(file, `
    import { defineCache } from ${cacheModule}
    export default defineCache('blocking', {
      key: id => id,
      ttlMs: 1000,
      inject: ['cacheDirectorySource'],
      load: (id, { cacheDirectorySource }, signal) => cacheDirectorySource(id, signal),
    })
  `)
  const { default: definition } = await import(pathToFileURL(file).href)
  let notifyLoading = (/** @type {AbortSignal} */ _signal) => {}
  let finish = () => {}
  const loading = new Promise(resolve => { notifyLoading = resolve })
  const finished = new Promise(resolve => { finish = () => resolve(undefined) })
  await app.plugin((ctx) => {
    ctx.provide('cacheDirectorySource', async (/** @type {string} */ id, /** @type {AbortSignal} */ signal) => {
      notifyLoading(signal)
      await finished
      signal.throwIfAborted()
      return id
    })
  }).await()
  const installed = await app.plugin(caches, { directory }).await()
  const handle = app.caches.resolve(definition)
  const reading = assert.rejects(handle.read('value'), /abort|inactive/i)
  await app.plugin({
    inject: ['caches', definition.serviceKey],
    apply(ctx) {
      ctx.effect(() => () => reading)
    },
  }).await()

  try {
    const signal = await loading
    const aborted = once(signal, 'abort', { signal: AbortSignal.timeout(3000) })
    let stopped = false
    const stopping = installed.dispose().then(() => { stopped = true })
    await aborted
    assert.equal(stopped, false)
    await assert.rejects(handle.get('value'), /inactive|not ready/i)
    finish()
    await Promise.all([reading, stopping])
    assert.equal(app.get('caches.blocking'), undefined)
  } finally {
    finish()
  }
})

test('a lease command failure still reaches its caller during directory disposal', { timeout: 5000 }, async t => {
  const { app, directory, redis } = await createHarness(t)
  const file = join(directory, 'failed.cache.mjs')
  await writeFile(file, simpleDefinition('failed'))
  const { default: definition } = await import(pathToFileURL(file).href)
  const installed = await app.plugin(caches, { directory }).await()
  const cache = app.caches.resolve(definition)
  const cause = new Error('Redis refused the lease command')
  let rejectCommand = (/** @type {Error} */ _cause) => {}
  const command = /** @type {Promise<never>} */ (new Promise((_resolve, reject) => { rejectCommand = reject }))
  let markStarted = () => {}
  const started = new Promise(resolve => { markStarted = () => resolve(undefined) })
  t.mock.method(redis, 'call', async () => 0)
  t.mock.method(redis, 'eval', () => {
    markStarted()
    return command
  })

  const reading = assert.rejects(cache.read('value'), error => {
    assert.ok(error instanceof LockAcquisitionError)
    assert.equal(error.cause, cause)
    return true
  })
  await started
  const stopping = installed.dispose()
  rejectCommand(cause)
  await Promise.all([reading, stopping])
})
