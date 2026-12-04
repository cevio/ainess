import { createHash } from 'node:crypto'
import { Cluster, type Redis } from 'ioredis'

export type RedisClient = Redis | Cluster

export function prepareRedisCodec<Value>(codec?: { encode(value: Value): string; decode(text: string): Value }) {
  if (codec === undefined) return
  const encode = codec?.encode
  const decode = codec?.decode
  if (typeof encode !== 'function' || typeof decode !== 'function') {
    throw new TypeError('codec must provide encode and decode functions')
  }
  return {
    encode: (value: Value): string => Reflect.apply(encode, codec, [value]),
    decode: (text: string): Value => Reflect.apply(decode, codec, [text]),
  }
}

export function getRedisPrimary(redis: RedisClient, key: string): Promise<string | null> {
  // EVAL stays on the primary even when ioredis redispatches a queued Cluster command.
  return redis instanceof Cluster
    ? redis.eval("return redis.call('GET', KEYS[1])", 1, key) as Promise<string | null>
    : redis.get(key)
}

export function redisKeyPart(value: string, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`)
  }
  // Preserve unpaired surrogates as their original code units.
  return createHash('sha256').update(value, 'utf16le').digest('hex')
}

export function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`)
  }
}

export function redisIntegerReply(value: unknown): number {
  const result = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value
  if (typeof result !== 'number' || !Number.isSafeInteger(result)) {
    throw new TypeError('Unexpected Redis integer reply')
  }
  return result
}
