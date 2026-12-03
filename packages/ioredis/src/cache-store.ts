import {
  assertPositiveInteger,
  getRedisPrimary,
  redisIntegerReply,
  redisKeyPart,
  type RedisClient,
} from './capabilities.js'
import {
  createLeaseLock,
  RedisLockOwnershipLostError,
  resolveRedisLockOptions,
  type RedisLeaseScope,
  type RedisLockOptions,
} from './lease.js'

export type RedisCacheLockOptions = Partial<Pick<RedisLockOptions, 'ttlMs' | 'retryAttempts' | 'retryDelayMs'>>

export interface RedisCacheCodec<Value> {
  encode(value: Value): string
  decode(text: string): Value
}

export interface RedisCacheOptions<Params, Value> {
  readonly namespace: string
  readonly key: (params: Params) => string
  readonly ttlMs: number
  readonly negativeTtlMs?: number
  readonly codec?: RedisCacheCodec<Value>
  readonly lock?: RedisCacheLockOptions
  readonly load: (params: Params, signal: AbortSignal) => Value | undefined | Promise<Value | undefined>
}

export interface RedisCache<Params, Value> {
  readonly get: (params: Params) => Promise<Value | undefined>
  readonly read: (params: Params) => Promise<Value | undefined>
  readonly refresh: (params: Params) => Promise<Value | undefined>
  readonly invalidate: (params: Params) => Promise<void>
}

const missingPayload = '0'
const valuePrefix = '1:'

const commitCache = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if #ARGV == 1 then
  redis.call('DEL', KEYS[2])
else
  redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
end
return 1
`

export function prepareRedisCache<Params, Value>(
  options: Omit<RedisCacheOptions<Params, Value>, 'load'>,
): (redis: RedisClient, load: RedisCacheOptions<Params, Value>['load'], lifetime?: AbortSignal) => RedisCache<Params, Value> {
  const { namespace, key, ttlMs, negativeTtlMs, codec, lock } = options
  const namespacePart = redisKeyPart(namespace, 'namespace')
  if (typeof key !== 'function') throw new TypeError('key must be a function')
  assertPositiveInteger(ttlMs, 'ttlMs')
  if (negativeTtlMs !== undefined) assertPositiveInteger(negativeTtlMs, 'negativeTtlMs')
  if (codec !== undefined && (typeof codec?.encode !== 'function' || typeof codec?.decode !== 'function')) {
    throw new TypeError('codec must provide encode and decode functions')
  }
  if (lock !== undefined && (typeof lock !== 'object' || lock === null || Array.isArray(lock))) {
    throw new TypeError('lock must be an options object')
  }
  const { ttlMs: leaseTtlMs = 10_000, retryAttempts = 50, retryDelayMs = 100 } = lock ?? {}
  const leaseOptions = resolveRedisLockOptions({ ttlMs: leaseTtlMs, retryAttempts, retryDelayMs })
  // Cache operations use automatic renewal, which the adapter supports for leases up to 24 hours.
  if (leaseOptions.ttlMs > 86_400_000) throw new RangeError('lock.ttlMs must be at most 86400000 milliseconds')

  function tagFor(params: Params): string {
    return `{${namespacePart}:${redisKeyPart(key(params), 'key')}}`
  }

  function encode(value: Value): string {
    const text = codec ? codec.encode(value) : JSON.stringify(value)
    if (typeof text !== 'string' || /[\uD800-\uDFFF]/u.test(text)) {
      throw new TypeError('Cache codec must return a lossless UTF-8 string')
    }
    return valuePrefix + text
  }

  function decode(text: string | null): Value | undefined {
    if (text === null || text === missingPayload) return undefined
    if (!text.startsWith(valuePrefix)) throw new TypeError('Invalid Redis cache payload')
    const payload = text.slice(valuePrefix.length)
    const value = codec ? codec.decode(payload) : JSON.parse(payload) as Value
    if (value === undefined) throw new TypeError('Cache codec cannot decode a stored value as undefined')
    return value
  }

  return (redis, load, lifetime) => {
    const valueKeyFor = (tag: string) => `cache:v1:${tag}`
    const lockFor = (tag: string) => createLeaseLock(redis, `lock:cache:${tag}`, leaseOptions)

    async function commit(lease: RedisLeaseScope, valueKey: string, ...write: [] | [string, number]) {
      lifetime?.throwIfAborted()
      if (lease.signal.aborted) throw new RedisLockOwnershipLostError(valueKey, lease.signal.reason)
      const reply = await redis.eval(commitCache, 2, lease.key, valueKey, lease.owner, ...write)
      if (redisIntegerReply(reply) !== 1) throw new RedisLockOwnershipLostError(valueKey)
    }

    async function loadValue(params: Params, valueKey: string, lease: RedisLeaseScope, refresh: boolean) {
      if (lease.signal.aborted) throw new RedisLockOwnershipLostError(valueKey, lease.signal.reason)
      const value = await load(params, lease.signal)
      if (value !== undefined) await commit(lease, valueKey, encode(value), ttlMs)
      else if (negativeTtlMs !== undefined) await commit(lease, valueKey, missingPayload, negativeTtlMs)
      else if (refresh) await commit(lease, valueKey)
      return value
    }

    return {
      async get(params) {
        return decode(await redis.get(valueKeyFor(tagFor(params))))
      },
      async read(params) {
        const tag = tagFor(params)
        const valueKey = valueKeyFor(tag)
        const cached = await redis.get(valueKey)
        if (cached !== null) return decode(cached)

        return lockFor(tag).withLease(async (lease) => {
          const current = await getRedisPrimary(redis, valueKey)
          return current === null ? loadValue(params, valueKey, lease, false) : decode(current)
        }, lifetime)
      },
      async refresh(params) {
        const tag = tagFor(params)
        return lockFor(tag).withLease((lease) => loadValue(params, valueKeyFor(tag), lease, true), lifetime)
      },
      async invalidate(params) {
        const tag = tagFor(params)
        await lockFor(tag).withLease((lease) => commit(lease, valueKeyFor(tag)), lifetime)
      },
    }
  }
}

export function createRedisCache<Params, Value>(
  redis: RedisClient,
  options: RedisCacheOptions<Params, Value>,
): RedisCache<Params, Value> {
  if (typeof options?.load !== 'function') throw new TypeError('load must be a function')
  return prepareRedisCache(options)(redis, options.load)
}
