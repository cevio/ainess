import assert from 'node:assert/strict'
import { Cluster } from 'ioredis'

function gate() {
  let open = () => {}
  const wait = new Promise((resolve) => { open = () => resolve(undefined) })
  return { wait, open }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {import('ioredis').Redis | Cluster} client
 */
export async function testRedisCaches(t, client) {
  const { createRedisCache } = await import('@ainess/ioredis/cache')
  const { RedisLockOwnershipLostError } = await import('@ainess/ioredis/lock')
  const other = client instanceof Cluster
    ? client.duplicate(undefined, { lazyConnect: true })
    : client.duplicate({ lazyConnect: true })
  t.after(() => other.disconnect())
  await other.connect()

  await t.test('reads through, refreshes, and distinguishes values from negatively cached misses', async (subtest) => {
    /** @type {number | boolean | null | undefined} */
    let source = 0
    let loads = 0
    let fail = false
    const cache = createRedisCache(client, {
      namespace: 'values',
      key: (/** @type {string} */ key) => key,
      ttlMs: 60_000,
      negativeTtlMs: 5_000,
      load() {
        loads++
        if (fail) throw new Error('source unavailable')
        return source
      },
    })
    const sends = subtest.mock.method(client, 'eval')
    assert.equal(await cache.get('item'), undefined)
    assert.equal(loads, 0)
    assert.equal(await cache.read('item'), 0)
    assert.equal(await cache.read('item'), 0)
    assert.equal(loads, 1)
    const write = sends.mock.calls.find(({ arguments: args }) => args[1] === 2)
    const valueKey = write?.arguments[3]
    assert.ok(typeof valueKey === 'string')
    const ttl = await client.pttl(valueKey)
    assert.ok(ttl > 30_000 && ttl <= 60_000)
    if (client instanceof Cluster) {
      const rawKey = `fixture:${valueKey}`
      const matches = await Promise.all(client.nodes('master').map((node) => node.keys(rawKey)))
      assert.deepEqual(matches.flat(), [rawKey])
    }

    source = false
    assert.equal(await cache.refresh('item'), false)
    fail = true
    await assert.rejects(cache.refresh('item'), /source unavailable/)
    assert.equal(await cache.get('item'), false)
    fail = false
    source = null
    assert.equal(await cache.refresh('item'), null)
    assert.equal(await cache.get('item'), null)

    source = undefined
    assert.equal(await cache.refresh('item'), undefined)
    const negativeTtl = await client.pttl(valueKey)
    assert.ok(negativeTtl > 0 && negativeTtl <= 5_000)
    const previousLoads = loads
    assert.equal(await cache.read('item'), undefined)
    assert.equal(loads, previousLoads)
    await cache.invalidate('item')
    assert.equal(await client.pttl(valueKey), -2)
    assert.equal(await cache.read('item'), undefined)
    assert.equal(loads, previousLoads + 1)
  })

  await t.test('a custom codec round-trips values and refreshing a missing value can delete the entry', async () => {
    /** @type {bigint | undefined} */
    let source = 0n
    const reads = { load: 0, encode: 0, decode: 0 }
    /** @type {import('@ainess/ioredis/cache').RedisCacheCodec<bigint>} */
    const codec = {
      get encode() {
        reads.encode++
        const encode = /** @this {object} @param {bigint} value */ function (value) {
          assert.equal(this, codec)
          return value.toString()
        }
        return Object.defineProperties(encode, {
          bind: { get() { assert.fail('Only invoke the encoder') } },
          length: { get() { assert.fail('Only invoke the encoder') } },
        })
      },
      get decode() {
        reads.decode++
        return Object.setPrototypeOf((/** @type {string} */ text) => BigInt(text), null)
      },
    }
    const cache = createRedisCache(client, {
      namespace: 'codec',
      key: (/** @type {string} */ key) => key,
      ttlMs: 60_000,
      get load() {
        reads.load++
        return () => source
      },
      codec,
    })
    assert.equal(await cache.read('item:{example}'), 0n)
    assert.equal(await cache.get('item:{example}'), 0n)
    source = undefined
    assert.equal(await cache.refresh('item:{example}'), undefined)
    assert.equal(await cache.get('item:{example}'), undefined)
    assert.deepEqual(reads, { load: 1, encode: 1, decode: 1 })
  })

  for (const [action, expected] of /** @type {const} */ (
    [['read', 'first'], ['refresh', 'second'], ['invalidate', undefined]]
  )) {
    await t.test(`${action} waits for a competing client's fill under the same lease`, async (subtest) => {
      const loading = gate()
      const release = gate()
      const contended = gate()
      const options = { namespace: `shared-${action}`, key: (/** @type {string} */ key) => key, ttlMs: 60_000 }
      const first = createRedisCache(client, {
        ...options,
        async load() {
          loading.open()
          await release.wait
          return 'first'
        },
      })
      const second = createRedisCache(other, {
        ...options,
        load() {
          assert.equal(action, 'refresh')
          return 'second'
        },
      })
      const evalOther = other.eval.bind(other)
      /**
       * @param {string | Buffer} script
       * @param {number | string} count
       * @param {...(string | Buffer | number)} args
       */
      const observeContention = async (script, count, ...args) => {
        const reply = await evalOther(script, count, ...args)
        if (typeof args[0] === 'string' && args[0].startsWith('lock:') && reply === null) contended.open()
        return reply
      }
      subtest.mock.method(other, 'eval', observeContention)

      const pending = first.read('item')
      await loading.wait
      const waiting = second[action]('item')
      try {
        await Promise.race([contended.wait, waiting.then(() => assert.fail('completed while fill is pending'))])
      } finally {
        release.open()
      }
      assert.deepEqual(await Promise.all([pending, waiting]), ['first', expected])
      assert.equal(await second.get('item'), expected)
    })
  }

  if (client instanceof Cluster) {
    await t.test('a miss seen on the read path rechecks the primary before calling the loader', async (subtest) => {
      let loads = 0
      const cache = createRedisCache(client, {
        namespace: 'primary-read',
        key: (/** @type {string} */ key) => key,
        ttlMs: 60_000,
        load: () => ++loads,
      })
      assert.equal(await cache.refresh('item'), 1)
      const reads = subtest.mock.method(client, 'get', async () => null)
      assert.equal(await cache.read('item'), 1)
      assert.equal(loads, 1)
      assert.equal(reads.mock.callCount(), 1)
    })
  }

  for (const action of /** @type {const} */ (['read', 'invalidate'])) {
    await t.test(`a delayed ${action} cannot change Redis after another client takes the lease`, async (subtest) => {
      const options = { namespace: `lost-${action}`, key: (/** @type {string} */ key) => key, ttlMs: 60_000 }
      const old = createRedisCache(client, { ...options, load: () => 'old' })
      const current = createRedisCache(other, { ...options, load: () => 'current' })
      const evalClient = client.eval.bind(client)
      let replaced = false
      /**
       * @param {string | Buffer} script
       * @param {number | string} count
       * @param {...(string | Buffer | number)} args
       */
      const replaceBeforeCommit = async (script, count, ...args) => {
        if (!replaced && count === 2 && typeof args[0] === 'string' && args[0].startsWith('lock:')) {
          replaced = true
          assert.equal(await other.del(args[0]), 1)
          if (action === 'read') await current.invalidate('item')
          else assert.equal(await current.refresh('item'), 'current')
        }
        return evalClient(script, count, ...args)
      }
      subtest.mock.method(client, 'eval', replaceBeforeCommit)

      await assert.rejects(old[action]('item'), RedisLockOwnershipLostError)
      assert.equal(replaced, true)
      assert.equal(await current.get('item'), action === 'read' ? undefined : 'current')
    })
  }
}
