import type { Cluster, Redis } from 'ioredis'

export const redisClientDrains = new WeakMap<Redis | Cluster, () => void>()
