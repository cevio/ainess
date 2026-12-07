import { addAbortListener } from 'node:events'
import { createRequire } from 'node:module'
import { isAbortFromSignal } from '@ainess/runtime/abort'
import type { RegistryClient } from '@ainess/registry-client'
import { prepareRpcDialAddress, rpcAddressKey, RpcError, type RpcAddress } from '@ainess/rpc'
import { isTimerDelay } from '@ainess/runtime'
import {
  captureFiberScope, normalizeInject, watchStartupInterruption, type DependencyName, type InjectedServices,
} from '@ainess/runtime/cordis'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import {
  prepareConfigApplication, watchConfigurationRetirement, type ApplicationLifetime, type SubscriptionSetup,
} from './application.js'
import { copyLocalOptions, copyOptionContainers, mergeConfigOptions, unmaskedOptions, type ConfigRecord } from './options.js'
import { switchTarget, type PluginOptions, type SwitchTargetOptions } from './switch.js'
import {
  configCenterServiceId, prepareConfigWatchRequest, type ConfigSnapshot, type ConfigSubscription,
} from './protocol.js'
import { configWatchSource } from './watch-source.js'
import { startWatch, type WatchedConfig } from './watch.js'

export { readConfigValue } from './protocol.js'
export { readConfigOptions } from './options.js'
export type { ConfigApplication, SubscriptionSetup } from './application.js'
export type { ConfigPath, ConfigSnapshot, ConfigSubscription, ConfigValue } from './protocol.js'
export type { WatchedConfig } from './watch.js'

export interface ConfigCenterOptions {
  address?: RpcAddress
  initialTimeoutMs?: number
  idleTimeoutMs?: number
  onError?: (error: unknown) => void
}

interface Subscription<T> {
  subscriptions: readonly ConfigSubscription[]
  parse: (snapshot: ConfigSnapshot) => T
}

export interface WatchConfigOptions<T> extends ConfigCenterOptions, Subscription<T> {}

const configCenterKey = 'configCenter'
const require = createRequire(import.meta.url)
const openWatch = Symbol.for('@ainess/config-center-client/open-watch/v1')
const reportConfigError = Symbol.for('@ainess/config-center-client/report-error/v1')
type WatchOwner = Pick<Context, 'effect' | 'logger'>

function isFiberWatchOwner(owner: WatchOwner): owner is WatchOwner & Pick<Context, 'fiber' | 'on'> {
  const { fiber, on } = owner as WatchOwner & Partial<Pick<Context, 'fiber' | 'on'>>
  return typeof on === 'function' && fiber !== undefined && fiber?.ctx?.fiber === fiber
}

export interface ConfigCenter {
  [openWatch]<T>(
    ctx: WatchOwner, view: PreparedSubscription<T>, signal: AbortSignal, label: string,
  ): Promise<WatchedConfig<T>>
  [reportConfigError](owner: WatchOwner, label: string, error: unknown): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly configCenter: ConfigCenter
  }
}

export type SubscribeConfigOptions<
  T, Api extends object, Inject extends readonly DependencyName[] = readonly [],
> = Subscription<T> & {
  readonly inject?: Inject
  setup(
    ctx: WatchOwner & InjectedServices<Inject>,
    options: SubscriptionSetup<NoInfer<T>>,
  ): Api | PromiseLike<Api>
} & (readonly [] extends Inject ? unknown : { readonly inject: Inject })

function interval(name: string, value: number): number {
  if (!isTimerDelay(value)) {
    throw new RangeError(name + ' must be an integer from 1 to 2147483647')
  }
  return value
}

function prepareConnection({ address, initialTimeoutMs = 5000, idleTimeoutMs = 30_000, onError }: ConfigCenterOptions) {
  return {
    address: address === undefined ? undefined : prepareRpcDialAddress(address),
    initialTimeoutMs: interval('initialTimeoutMs', initialTimeoutMs),
    idleTimeoutMs: interval('idleTimeoutMs', idleTimeoutMs),
    onError,
  }
}

function prepareSubscription<T>({ subscriptions, parse }: Subscription<T>) {
  if (typeof parse !== 'function') throw new TypeError('Expected a configuration parser')
  return { parse, request: prepareConfigWatchRequest({ subscriptions }) }
}

type PreparedSubscription<T> = ReturnType<typeof prepareSubscription<T>>

export function configCenter(options: ConfigCenterOptions = {}): Plugin.Object<void> {
  const connection = prepareConnection(options)
  return {
    name: configCenterKey,
    inject: connection.address ? [] : ['registryClient'],
    apply(ctx) { ctx.provide(configCenterKey, bindConfigCenter(ctx, connection).center) },
  }
}

export function subscribeConfig<
  T, Api extends object, const Inject extends readonly DependencyName[] = readonly [],
>(options: SubscribeConfigOptions<T, Api, Inject>) {
  const view = prepareSubscription(options)
  const { setup } = options
  if (typeof setup !== 'function') throw new TypeError('Expected a service setup function')
  const inject = normalizeInject(options.inject, 'Service configuration inject')
  return {
    inject: [configCenterKey, ...inject] as readonly [typeof configCenterKey, ...Inject],
    setup(ctx: WatchOwner & InjectedServices<Inject> & Pick<Context, 'configCenter'>,
      { signal }: { readonly signal: AbortSignal },
    ): Promise<Api> {
      const lifetime = isFiberWatchOwner(ctx) ? { signal: watchConfigurationRetirement(ctx) } : undefined
      return setupSubscription(ctx, view, signal, options => setup(ctx, options), 'service configuration', lifetime)
    },
  }
}

type LocalOptions<P extends Plugin> = Partial<NonNullable<PluginOptions<P>>> | undefined
type OptionResolver<T> = (options: Readonly<Record<string, unknown>>) => T
type ResolvedSwitchOptions<P extends Plugin, Key extends string> =
  SwitchTargetOptions<NoInfer<PluginOptions<P>>, Key> & Subscription<ConfigRecord> & {
    resolveOptions: OptionResolver<NoInfer<PluginOptions<P>>>
  }
type DirectSwitchOptions<P extends Plugin, Key extends string> =
  SwitchTargetOptions<NoInfer<PluginOptions<P>>, Key> & Subscription<NoInfer<PluginOptions<P>>>

export function switchWithConfig<P extends Plugin, Key extends string = string>(
  target: P, options: ResolvedSwitchOptions<P, Key>,
): Plugin.Object<LocalOptions<P>>
export function switchWithConfig<P extends Plugin, Key extends string = string>(
  target: P, options: DirectSwitchOptions<P, Key>,
): Plugin.Object<void>
export function switchWithConfig<P extends Plugin, Key extends string = string>(
  target: P, options: DirectSwitchOptions<P, Key> | ResolvedSwitchOptions<P, Key>,
): Plugin.Object<void> | Plugin.Object<LocalOptions<P>> {
  const { serviceKey, validateUpdate, preparePublish, beginDrain, waitForDrain } = options
  if (typeof serviceKey !== 'string' || !serviceKey.trim() || serviceKey === configCenterKey) {
    throw new TypeError('Expected a configured service key')
  }
  const inject = target.inject
  if (inject) {
    const { Inject } = require('@deepseek-ai/cordis') as typeof import('@deepseek-ai/cordis')
    if (Object.keys(Inject.resolve(inject)).length) {
      throw new TypeError('A switchWithConfig target must not declare inject dependencies')
    }
  }
  const switchOptions = { serviceKey, validateUpdate, preparePublish, beginDrain, waitForDrain }
  if ('resolveOptions' in options) {
    const view = prepareSubscription(options)
    const { resolveOptions } = options
    return configurePlugin(serviceKey, (ctx, overrides: LocalOptions<P>, report) => {
      const bound = bindOptions(view, overrides, resolveOptions)
      return { view: bound.view, ...switchTarget(ctx, target, switchOptions, bound.resolve, report) }
    })
  }
  const view = prepareSubscription<PluginOptions<P>>(options)
  return configurePlugin<PluginOptions<P>>(serviceKey, (ctx, _, report) => ({
    view,
    ...switchTarget<P, Key, PluginOptions<P>>(ctx, target, switchOptions, copyOptionContainers, report),
  }))
}

function bindOptions<T>(
  view: PreparedSubscription<ConfigRecord>, overrides: object | undefined, resolver: OptionResolver<T>,
) {
  const local = copyLocalOptions({ ...overrides })
  return {
    view: { ...view, parse: (snapshot: ConfigSnapshot) => unmaskedOptions(view.parse(snapshot), local) },
    resolve: (remote: ConfigRecord) => resolver(mergeConfigOptions(remote, local)),
  }
}

export interface AppliedOptions<T> {
  readonly initial: T
  readonly signal: AbortSignal
  onApplyConfig(application: {
    applyConfig(next: T, change: {
      readonly current: Readonly<T>
      readonly signal: AbortSignal
      commit(): void
    }): void | PromiseLike<void>
    dispose?(): void | PromiseLike<void>
  }): void
}

export interface ApplyWithConfigOptions<T> extends Subscription<ConfigRecord> {
  name: string
  inject?: readonly string[]
  resolveOptions: OptionResolver<T>
  setup(ctx: Context, options: AppliedOptions<NoInfer<T>>): void | PromiseLike<void>
}

export function applyWithConfig<T, Overrides extends object = Partial<T>>(
  options: ApplyWithConfigOptions<T>,
): Plugin.Object<Overrides | undefined> {
  const view = prepareSubscription(options)
  const { name, resolveOptions, setup } = options
  const inject = normalizeInject(options.inject, 'Configured plugin inject')
  return configurePlugin(name, (ctx, overrides: Overrides | undefined) => {
    const bound = bindOptions(view, overrides, resolveOptions)
    return {
      view: bound.view,
      signal: watchConfigurationRetirement(ctx),
      async setup({ config, signal, onApplyConfig }) {
        const initial = config.initial
        let current = bound.resolve(initial)
        signal.throwIfAborted()
        await setup(ctx, {
          initial: current,
          signal,
          onApplyConfig(application) {
            onApplyConfig({
              current: initial,
              async applyConfig(remote, change) {
                const candidate = bound.resolve(remote)
                change.signal.throwIfAborted()
                await application.applyConfig(candidate, {
                  current,
                  signal: change.signal,
                  commit() {
                    change.commit()
                    current = candidate
                  },
                })
                current = candidate
              },
              dispose: application.dispose?.bind(application),
            })
          },
        })
      },
    }
  }, inject)
}

type ConfiguredTarget<T> = ApplicationLifetime & {
  view: PreparedSubscription<T>
  setup(options: SubscriptionSetup<T>): Promise<void>
}

function configurePlugin<T, Options = void>(
  label: string, createTarget: (ctx: Context, options: Options, report: (error: unknown) => void) => ConfiguredTarget<T>,
  inject: readonly string[] = [],
): Plugin.Object<Options> {
  return {
    name: `${label} configuration`,
    inject: [configCenterKey, ...inject],
    async apply(ctx, options) {
      const scope = captureFiberScope(ctx)
      const startup = new AbortController()
      let { signal } = startup
      const interrupt = () => startup.abort()
      const stopStartup = watchStartupInterruption(ctx, interrupt)
      const stopDependency = ctx.on('internal/service', key => {
        if (Object.hasOwn(ctx.fiber.inject, key) && !scope.isCurrent()) interrupt()
      })
      try {
        const center = ctx.configCenter
        const report = (error: unknown) => center[reportConfigError](ctx, label, error)
        const { view, setup, ...lifetime } = createTarget(ctx, options, report)
        if (lifetime.signal) signal = AbortSignal.any([signal, lifetime.signal])
        await setupSubscription(ctx, view, signal, setup, label, lifetime)
      } catch (error) {
        if (!isAbortFromSignal(error, signal)) throw error
      } finally {
        stopStartup()
        await stopDependency()
      }
    },
  }
}

async function setupSubscription<T, Result>(
  ctx: WatchOwner & Pick<Context, 'configCenter'>, view: PreparedSubscription<T>, signal: AbortSignal,
  setup: (options: SubscriptionSetup<T>) => Result | PromiseLike<Result>, label: string,
  lifetime?: ApplicationLifetime,
): Promise<Result> {
  const center = ctx.configCenter
  const config = await center[openWatch](ctx, view, signal, label)
  signal.throwIfAborted()
  let start: (() => void) | undefined
  let settingUp = true
  const onApplyConfig: SubscriptionSetup<T>['onApplyConfig'] = (application) => {
    if (!settingUp || start) throw new Error('Register onApplyConfig once during setup()')
    const report = (error: unknown) => center[reportConfigError](ctx, label, error)
    start = prepareConfigApplication(ctx, config, application, report, lifetime)
  }
  try {
    const api = await setup({ config, signal, onApplyConfig })
    signal.throwIfAborted()
    start?.()
    return api
  } finally {
    settingUp = false
  }
}

export function watchConfig<T>(serviceKey: string, options: WatchConfigOptions<T>): Plugin.Object<void> {
  if (typeof serviceKey !== 'string' || !serviceKey.trim()) throw new TypeError('Expected a configuration service key')
  const view = prepareSubscription(options)
  const connection = prepareConnection(options)
  return {
    name: serviceKey,
    inject: connection.address ? [] : ['registryClient'],
    async apply(ctx: Context) {
      const { center, registry } = bindConfigCenter(ctx, connection)
      const startup = new AbortController()
      const interrupted = new DOMException('Configuration watch startup interrupted', 'AbortError')
      const interrupt = () => startup.abort(interrupted)
      // A pending Cordis startup may wait for apply() before draining its effects.
      const stopStartupInterruption = watchStartupInterruption(ctx, interrupt)
      const stopRegistryChange = registry && ctx.on('internal/service', (name) => {
        if (name === 'registryClient' && ctx.get(name) !== registry) interrupt()
      })
      try {
        const current = await center[openWatch](ctx, view, startup.signal, serviceKey)
        startup.signal.throwIfAborted()
        ctx.provide(serviceKey, current)
      } catch (error) {
        if (error !== interrupted) throw error
      } finally {
        stopRegistryChange?.()
        stopStartupInterruption()
      }
    },
  }
}

function bindConfigCenter(ctx: Context, connection: ReturnType<typeof prepareConnection>) {
  const { address, initialTimeoutMs, idleTimeoutMs, onError } = connection
  const target: { address: RpcAddress; registry?: undefined } | { address?: undefined; registry: RegistryClient }
    = address ? { address } : { registry: ctx.registryClient }
  const identity = target.address ? rpcAddressKey(target.address) : target.registry
  const root = ctx.root
  const resolveAddress = async (signal: AbortSignal): Promise<RpcAddress> => {
    if (target.address) return target.address
    const selected = await target.registry.discovery.pick({ service: configCenterServiceId }, { signal })
    if (!selected) throw new RpcError('UNAVAILABLE', 'Registry has no configuration center instance')
    return selected
  }
  const center: ConfigCenter = {
    [reportConfigError](owner, label, error) {
      try {
        if (onError) void Promise.resolve(onError(error)).catch(() => {})
        else owner.logger.warn('Configuration watch %s: %s', label, error instanceof Error ? error.message : error)
      } catch {
        // Observers do not own the connection or the active configuration.
      }
    },
    async [openWatch]<T>(owner: WatchOwner, { parse, request }: PreparedSubscription<T>, signal: AbortSignal,
      label: string,
    ) {
      signal.throwIfAborted()
      const lifecycle = new AbortController()
      let watch: ReturnType<typeof startWatch<T>> | undefined
      owner.effect(() => async () => {
        lifecycle.abort()
        await watch?.closed
      }, 'configuration watch')
      const abort = addAbortListener(signal, () => lifecycle.abort(signal.reason))
      try {
        const source = configWatchSource(root, identity, { resolveAddress, request, idleTimeoutMs })
        const report = (error: unknown) => center[reportConfigError](owner, label, error)
        watch = startWatch({ parse, initialTimeoutMs, report }, lifecycle, source)
        const current = await watch.ready
        signal.throwIfAborted()
        return current
      } catch (error) {
        lifecycle.abort()
        await watch?.closed
        throw error
      } finally {
        abort[Symbol.dispose]()
      }
    },
  }
  return { center, registry: target.registry }
}
