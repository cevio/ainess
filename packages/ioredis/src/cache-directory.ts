import { importModules, scanModules, type LoadModulesOptions } from '@ainess/loader'
import type { Context, Fiber, FiberState } from '@deepseek-ai/cordis'
import { prepareRedisCache, type RedisCache, type RedisCacheOptions } from './cache-store.js'

type Dependency = keyof Context & string

type IncludesDependency<Inject extends readonly Dependency[], Name extends Dependency> =
  Inject extends readonly [infer First, ...infer Rest extends readonly Dependency[]]
    ? [First] extends [Name] ? true : IncludesDependency<Rest, Name>
    : false

type RequiredDependency<Inject extends readonly Dependency[]> = {
  [Name in Inject[number]]: IncludesDependency<Inject, Name> extends true ? Name : never
}[Inject[number]]

type InjectedServices<Inject extends readonly Dependency[]> = Pick<Context, RequiredDependency<Inject>>
  & Partial<Pick<Context, Exclude<Inject[number], RequiredDependency<Inject>>>>

declare const cacheType: unique symbol

export interface CacheDefinition<Name extends string, Params, Value> {
  readonly name: Name
  readonly serviceKey: `caches.${Name}`
  readonly [cacheType]: RedisCache<Params, Value>
}

export type CacheDirectoryOptions = Omit<LoadModulesOptions, 'suffix'>

export interface CacheRegistry {
  resolve<Name extends string, Params, Value>(definition: CacheDefinition<Name, Params, Value>): RedisCache<Params, Value>
}

type DefineCacheOptions<Params, Value, Inject extends readonly Dependency[]> =
  Omit<RedisCacheOptions<Params, Value>, 'namespace' | 'load'> & {
    namespace?: string
    inject?: Inject
    load: (params: Params, dependencies: InjectedServices<Inject>, signal: AbortSignal) =>
      Value | undefined | Promise<Value | undefined>
  } & ([] extends Inject ? unknown : { inject: Inject })

type AnyCacheDefinition = CacheDefinition<string, never, unknown>

interface PreparedCacheDefinition {
  readonly inject: readonly Dependency[]
  bind(ctx: Context, lifetime: AbortSignal): RedisCache<never, unknown>
}

interface MountedCache {
  readonly definition: AnyCacheDefinition
  readonly handle: RedisCache<never, unknown>
}

const definitions = new WeakMap<AnyCacheDefinition, PreparedCacheDefinition>()
const active: FiberState.ACTIVE = 2
const unloading: FiberState.UNLOADING = 5

export function defineCache<const Name extends string, Params, Value, const Inject extends readonly Dependency[] = []>(
  name: Name,
  { namespace = name, inject, load, ...options }: DefineCacheOptions<Params, Value, Inject>,
): CacheDefinition<Name, Params, Value> {
  if (typeof name !== 'string' || !name.trim() || name.includes('.')) {
    throw new TypeError('Cache name must be a non-empty service name without dots')
  }
  if (typeof load !== 'function') throw new TypeError('Cache load must be a function')
  if (inject !== undefined && !Array.isArray(inject)) throw new TypeError('Cache inject must be an array of service names')
  const names: readonly Dependency[] = [...new Set(inject ?? [])]
  if (names.some(name => typeof name !== 'string' || !name)) {
    throw new TypeError('Cache inject entries must be non-empty service names')
  }
  const prepare = prepareRedisCache({ ...options, namespace })
  const definition = Object.freeze({ name, serviceKey: `caches.${name}` }) as CacheDefinition<Name, Params, Value>
  definitions.set(definition, {
    inject: names,
    bind(ctx, lifetime) {
      const dependencies: InjectedServices<Inject> = Object.create(null)
      for (const service of names) Reflect.set(dependencies, service, ctx[service])
      return prepare(ctx.ioredis, async (params, leaseSignal) => {
        const signal = AbortSignal.any([lifetime, leaseSignal])
        signal.throwIfAborted()
        const result = await load(params, dependencies, signal)
        signal.throwIfAborted()
        return result
      })
    },
  })
  return definition
}

function decodeDefinition(value: unknown) {
  const definition = value as AnyCacheDefinition
  const prepared = definitions.get(definition)
  if (!prepared) throw new TypeError('The default export must be a result of defineCache()')
  return { definition, prepared }
}

function directoryLifetime(ctx: Context) {
  const abort = new AbortController()
  const { signal } = abort
  const owners = new Map<Fiber, string | symbol>()
  for (let owner = ctx.fiber; !owners.has(owner); owner = owner.parent.fiber) {
    owners.set(owner, owner['_runner'].epoch)
  }
  const scopes = [...owners]
  const redis = ctx.ioredis
  const stop = () => abort.abort()
  ctx.on('internal/plugin', (fiber) => {
    if (owners.has(fiber) && fiber.uid === null) stop()
  })
  ctx.on('internal/status', (fiber, previous) => {
    if (owners.has(fiber) && previous === active) stop()
  })
  ctx.on('internal/service', (name) => {
    if (name === 'ioredis' && ctx.get(name) !== redis) stop()
  })
  ctx.effect(() => stop, 'cache directory lifetime')

  // A replaced activation may still be waiting for its current ESM import to finish.
  const isCancelled = () => signal.aborted || scopes.some(([fiber, epoch]) => (
    fiber.uid === null || fiber.state === unloading || fiber['_runner'].epoch !== epoch
  ))
  return { signal, isCancelled, stop }
}

function mountCache(ctx: Context, definition: AnyCacheDefinition, prepared: PreparedCacheDefinition, signal: AbortSignal) {
  const abort = new AbortController()
  const lifetime = AbortSignal.any([signal, abort.signal])
  const cache = prepared.bind(ctx, lifetime)
  const pending = new Set<Promise<unknown>>()
  const { serviceKey } = definition
  const invoke = async <Result>(task: () => Promise<Result>): Promise<Result> => {
    if (lifetime.aborted) throw new Error(`Cache "${definition.name}" is inactive`)
    const operation = task()
    pending.add(operation)
    try {
      return await operation
    } finally {
      pending.delete(operation)
    }
  }
  const mounted: MountedCache = {
    definition,
    handle: {
      get: (params) => invoke(() => cache.get(params)),
      read: (params) => invoke(() => cache.read(params)),
      refresh: (params) => invoke(() => cache.refresh(params)),
      invalidate: (params) => invoke(() => cache.invalidate(params)),
    },
  }
  // Cancel running loaders before Cordis waits for the dependent consumers to finish cleanup.
  ctx.on('internal/status', (fiber, previous) => {
    if (fiber === ctx.fiber && previous === active) abort.abort()
  })
  ctx.effect(() => async () => {
    abort.abort()
    await Promise.allSettled(pending)
  }, `cache ${definition.name}`)
  ctx.provide(serviceKey, mounted)
}

export const caches = {
  name: 'caches',
  inject: ['ioredis'],
  async apply(ctx: Context, options: CacheDirectoryOptions): Promise<void> {
    const { signal, isCancelled, stop } = directoryLifetime(ctx)
    const registrations: Fiber[] = []
    let committed = false
    try {
      const files = await scanModules({ ...options, suffix: 'cache' })
      const modules = []
      const sources = new Map<string, string>()
      for (const file of files) {
        if (isCancelled()) return
        const [module] = await importModules([file], decodeDefinition, signal)
        const { value: { definition } } = module
        const prior = sources.get(definition.name)
        if (prior !== undefined) {
          throw new Error(`Duplicate cache "${definition.name}" in ${prior} and ${file.relativePath}`)
        }
        sources.set(definition.name, file.relativePath)
        modules.push(module)
      }
      if (isCancelled()) return

      for (const { file, value: { definition } } of modules) {
        if (ctx.reflect._getImpl(definition.serviceKey, false)) {
          throw new Error(`Failed to register ${file.relativePath}: service "${definition.serviceKey}" already exists`)
        }
      }
      const registered = new Set(modules.map(({ value }) => value.definition))
      const registry: CacheRegistry = {
        resolve<Name extends string, Params, Value>(definition: CacheDefinition<Name, Params, Value>) {
          if (!registered.has(definition)) throw new Error(`Cache "${definition?.name}" is not registered`)
          const mounted: MountedCache | undefined = ctx.get(definition.serviceKey)
          if (signal.aborted || mounted?.definition !== definition) {
            throw new Error(`Cache "${definition.name}" is inactive`)
          }
          return mounted.handle as RedisCache<Params, Value>
        },
      }
      // Reserve the registry first. Cordis publishes it after directory startup completes.
      ctx.provide('caches', registry)

      for (const { file, value: { definition, prepared } } of modules) {
        if (isCancelled()) return
        try {
          const fiber = ctx.plugin({
            name: definition.serviceKey,
            inject: [...new Set(['ioredis', ...prepared.inject])],
            apply(scope) { mountCache(scope, definition, prepared, signal) },
          })
          registrations.push(fiber)
          await fiber.await()
        } catch (cause) {
          const detail = cause instanceof Error ? `: ${cause.message}` : ''
          throw new Error(`Failed to register cache from ${file.relativePath}${detail}`, { cause })
        }
      }
      if (isCancelled()) return
      committed = true
    } catch (error) {
      if (!isCancelled()) throw error
    } finally {
      if (!committed) {
        stop()
        await Promise.allSettled(registrations.map(fiber => fiber.dispose()))
      }
    }
  },
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly caches: CacheRegistry
  }
}
