import { isAbortFromSignal } from '@ainess/runtime/abort'
import {
  captureFiberScope, normalizeInject, watchStartupInterruption, type DependencyName, type InjectedServices,
} from '@ainess/runtime/cordis'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import type { PluginEntry } from './index.js'

const definitionsKey = Symbol.for('@ainess/framework/service-definitions/v1')
const globals = globalThis as typeof globalThis & { [definitionsKey]?: WeakSet<object> }
const definitions = globals[definitionsKey] ??= new WeakSet()
declare const serviceApi: unique symbol

export interface ServiceDefinition<Name extends string, Api extends object> extends PluginEntry {
  readonly name: Name
  readonly [serviceApi]: Api
}

export type InferService<Definition extends ServiceDefinition<string, object>> = Definition[typeof serviceApi]

type SetupContext<Inject extends readonly DependencyName[]> = Pick<Context, 'effect' | 'logger'>
  & InjectedServices<Inject>

type Setup<Api extends object, Inject extends readonly DependencyName[]> = (
  ctx: SetupContext<Inject>, options: { readonly signal: AbortSignal },
) => Api | PromiseLike<Api>

export type DefineServiceOptions<Api extends object, Inject extends readonly DependencyName[] = readonly []> = {
  readonly inject?: Inject
  setup: Setup<Api, Inject>
} & (readonly [] extends Inject ? unknown : { readonly inject: Inject })

export function defineService<
  const Name extends string, Api extends object, const Inject extends readonly DependencyName[] = readonly [],
>(name: Name, options: DefineServiceOptions<Api, Inject>): ServiceDefinition<Name, Api> {
  if (typeof name !== 'string' || !name.trim() || name === 'then' || name === 'prototype' || name.startsWith('_')
    || String(Number.parseInt(name)) === name || Reflect.has(Context.prototype, name)) {
    throw new TypeError(`Invalid or reserved service name "${name}"`)
  }
  if (!options || typeof options !== 'object' || Object.keys(options).some(key => key !== 'inject' && key !== 'setup')) {
    throw new TypeError(`Service "${name}" options must contain setup and optional inject`)
  }
  const { setup } = options
  if (typeof setup !== 'function') throw new TypeError(`Service "${name}" setup must be a function`)
  const inject = normalizeInject(options.inject, `Service "${name}" inject`)
  const plugin = { name, inject, apply: (ctx: Context) => setupService<Api, Inject>(ctx, name, setup) }
  const definition = Object.freeze({
    name,
    mount(ctx: Context): Fiber {
      if (Object.hasOwn(ctx.root, name)) throw new TypeError(`Reserved Context field "${name}"`)
      return ctx.plugin(plugin)
    },
  })
  definitions.add(definition)
  return definition as ServiceDefinition<Name, Api>
}

export function readServiceDefinition(value: unknown): ServiceDefinition<string, object> {
  if (typeof value !== 'object' || value === null || !definitions.has(value)) {
    throw new TypeError('The default export must be a result of defineService()')
  }
  return value as ServiceDefinition<string, object>
}

async function setupService<Api extends object, Inject extends readonly DependencyName[]>(
  ctx: Context, name: string, setup: Setup<Api, Inject>,
): Promise<void> {
  const scope = captureFiberScope(ctx)
  const startup = new AbortController()
  const { signal } = startup
  const interrupt = () => startup.abort()
  const stopWatching = watchStartupInterruption(ctx, interrupt)
  const stopDependency = ctx.on('internal/service', (key) => {
    if (Object.hasOwn(ctx.fiber.inject, key) && !scope.isCurrent()) interrupt()
  })
  try {
    const api = await setup(ctx as SetupContext<Inject>, { signal })
    if (signal.aborted || !scope.isCurrent()) return
    if ((typeof api !== 'object' || api === null) && typeof api !== 'function') {
      throw new TypeError(`Service "${name}" setup must return an API object or function`)
    }
    ctx.provide(name, api)
  } catch (error) {
    if (!isAbortFromSignal(error, signal)) throw error
  } finally {
    stopWatching()
    await stopDependency()
  }
}
