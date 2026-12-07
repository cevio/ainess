import { ioredisFromConfig } from '@ainess/ioredis/config-center'
import type { Context } from '@deepseek-ai/cordis'
import { use } from '../../framework/dist/index.js'

declare const ctx: Context

const redis = ioredisFromConfig({ namespace: 'redis', paths: [['cache']] })
ctx.plugin(redis)
use(redis)
use(redis, { db: 1, path: undefined, retryStrategy: attempts => attempts * 100 })
use(redis, { clusterOptions: { redisOptions: { password: 'local' } } })
// @ts-expect-error Redis options retain the native field type.
use(redis, { db: '1' })
// @ts-expect-error Cluster and standalone options are mutually exclusive.
use(redis, { startupNodes: ['localhost:7000'], db: 1 })
const result: string | null = await ctx.ioredis.get('key')
console.assert(result === null || typeof result === 'string')
