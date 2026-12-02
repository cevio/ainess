import { defineCache, type CacheDefinition, type RedisCache } from '@ainess/ioredis/cache'
import type { Context } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly cacheDirectorySource: (id: string, signal: AbortSignal) => Promise<string | undefined>
  }
}

declare const ctx: Context
const inventory = defineCache('inventory', {
  key: ({ itemId }: { itemId: string }) => itemId,
  ttlMs: 1_000,
  inject: ['cacheDirectorySource'],
  load(params, dependencies, signal) {
    // @ts-expect-error The loader receives only explicitly declared dependencies.
    dependencies.ioredis
    return dependencies.cacheDirectorySource(params.itemId, signal)
  },
})

const name: 'inventory' = inventory.name
const serviceKey: 'caches.inventory' = inventory.serviceKey
const value: string | undefined = await ctx.caches.resolve(inventory).read({ itemId: '42' })
console.assert(name === 'inventory' && serviceKey === 'caches.inventory' && typeof value === 'string')

// @ts-expect-error The definition determines the cache's input type.
await ctx.caches.resolve(inventory).read({ itemId: 42 })
// @ts-expect-error Missing entries are represented in the return type.
const required: string = await ctx.caches.resolve(inventory).read({ itemId: '42' })
console.assert(typeof required === 'string')
// @ts-expect-error An object with a matching name and service key is not a definition.
ctx.caches.resolve({ name, serviceKey })

declare const useSource: boolean
const maybeSources = useSource ? ['cacheDirectorySource'] as const : [] as const
defineCache('optional', {
  key: (itemId: string) => itemId,
  ttlMs: 1_000,
  inject: maybeSources,
  load(itemId, dependencies, signal) {
    // @ts-expect-error An injection declared only in one branch is optional.
    dependencies.cacheDirectorySource(itemId, signal)
    return dependencies.cacheDirectorySource?.(itemId, signal)
  },
})

const literal = defineCache('literal', {
  key: (id: 'only') => id,
  ttlMs: 1_000,
  load: id => id,
})
// @ts-expect-error A definition for a literal input cannot accept arbitrary strings.
const widenedDefinition: CacheDefinition<'literal', string, 'only'> = literal
// @ts-expect-error The resolved handle must also retain the literal input type.
const widenedCache: RedisCache<string, 'only'> = ctx.caches.resolve(literal)
await ctx.caches.resolve(widenedDefinition).read('invalid')
await widenedCache.read('invalid')
