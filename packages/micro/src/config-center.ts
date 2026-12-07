import { applyWithConfig, readConfigOptions, type ConfigSubscription } from '@ainess/config-center-client'
import { resolveKeepAliveInitialDelay } from '@ainess/rpc'
import { isTimerDelay, maximumTimerDelay } from '@ainess/runtime'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { ConfiguredMicroListener, serialMicroChanges, type ConfiguredMicroSource } from './config-listener.js'
import { MicroConfigRuntime } from './config-runtime.js'
import type { MicroControllerDirectoryOptions } from './controllers.js'
import type { MicroPluginOptions, MicroRegistryOptions } from './index.js'
import { getMicroListenerOwner, type MicroListenerOptions } from './listener.js'
import { watchServiceIds } from './service-ids.js'

export interface MicroOptionsOverrides extends Omit<Partial<MicroPluginOptions>, 'registry' | 'controllers'> {
  registry?: Partial<MicroRegistryOptions>
  controllers?: Partial<MicroControllerDirectoryOptions>
  switchTimeoutMs?: number
}

type ConfiguredMicroOptions = MicroPluginOptions & { switchTimeoutMs: number }

function record(value: unknown, label: string): Readonly<Record<string, unknown>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`Expected ${label} options object`)
  }
  return value as Readonly<Record<string, unknown>>
}

function checkServices(value: unknown): void {
  if (value === undefined) return
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id.trim())) {
    throw new TypeError('Expected Micro services to be a list of non-blank IDs')
  }
}

function resolveMicro(options: Readonly<Record<string, unknown>>): ConfiguredMicroOptions {
  const { host, port, listen = false } = record(options.registry, 'Micro registry')
  const { switchTimeoutMs = 30_000 } = options
  if (!isTimerDelay(switchTimeoutMs)) {
    throw new RangeError(`switchTimeoutMs must be an integer from 1 to ${maximumTimerDelay}`)
  }
  if (typeof listen !== 'boolean') throw new TypeError('registry.listen must be a boolean')
  if (typeof host !== 'string' || (!host.trim() && !(listen && !host))) {
    throw new TypeError('Expected registry.host to be a non-blank host')
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < (listen ? 0 : 1) || port > 65_535) {
    throw new RangeError('Expected registry.port to be a valid port')
  }
  checkServices(options.services)
  if (options.controllers !== undefined) record(options.controllers, 'Micro controllers')
  return { ...options, switchTimeoutMs } as unknown as ConfiguredMicroOptions
}

function resolveListener(options: Readonly<Record<string, unknown>>): MicroListenerOptions {
  const { host, port } = options
  if (host !== undefined && (typeof host !== 'string' || (host && !host.trim()))) {
    throw new TypeError('Expected a valid Micro listener host')
  }
  if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535)) {
    throw new RangeError('Expected a valid Micro listener port')
  }
  checkServices(options.services)
  if (options.onPeer !== undefined && typeof options.onPeer !== 'function') {
    throw new TypeError('Expected Micro listener onPeer to be a function')
  }
  resolveKeepAliveInitialDelay(options.keepAliveInitialDelayMs as number | undefined)
  return options as MicroListenerOptions
}

export function microFromConfig(location: ConfigSubscription): Plugin.Object<MicroOptionsOverrides | undefined> {
  const selection = structuredClone(location)
  return applyWithConfig<ConfiguredMicroOptions, MicroOptionsOverrides>({
    name: 'micro',
    subscriptions: [selection],
    parse(snapshot) {
      const options = readConfigOptions(snapshot, selection)
      if (Object.hasOwn(options, 'switchTimeoutMs')) throw new TypeError('switchTimeoutMs is a local Micro option')
      return options
    },
    resolveOptions: resolveMicro,
    async setup(ctx, { initial: { switchTimeoutMs, ...initial }, signal, onApplyConfig }) {
      const runtime = new MicroConfigRuntime(ctx, switchTimeoutMs)
      onApplyConfig({
        applyConfig({ switchTimeoutMs: _timeout, ...next }, { signal, commit }) {
          return runtime.replace(next, signal, commit)
        },
        dispose: () => runtime.close(),
      })
      await runtime.start(initial, signal)
    },
  })
}

function fixedMicroSource(
  ctx: Context, initial: MicroListenerOptions, listener: ConfiguredMicroListener,
): ConfiguredMicroSource {
  const enqueue = serialMicroChanges()
  const lifetime = new AbortController()
  let options = initial
  const update = (
    optionsOverride: MicroListenerOptions | undefined, signal: AbortSignal, commit?: () => void,
  ) => enqueue(async () => {
    const next = optionsOverride ?? options
    const operation = AbortSignal.any([signal, lifetime.signal])
    operation.throwIfAborted()
    const staged = await listener.prepare({
      registry: ctx.registryClient,
      methods: ctx.microControllers,
      services: ctx.get('microServices'),
    }, operation, next)
    let applied = false
    try {
      staged.check()
      const { drain, retire } = staged.commit()
      applied = true
      options = next
      commit?.()
      await Promise.all([drain, retire])
    } catch (error) {
      if (!applied) await staged.rollback()
      throw error
    }
  })
  const stopWatching = watchServiceIds(ctx, lifetime.signal, signal => update(undefined, signal))
  return {
    update,
    async dispose() {
      lifetime.abort()
      listener.interrupt()
      await stopWatching()
      await enqueue(() => listener.close())
    },
  }
}

export function microListenerFromConfig(location: ConfigSubscription): Plugin.Object<MicroListenerOptions | undefined> {
  const selection = structuredClone(location)
  return applyWithConfig<MicroListenerOptions, MicroListenerOptions>({
    name: 'micro-listener',
    inject: ['registryClient', 'microControllers'],
    subscriptions: [selection],
    parse: snapshot => readConfigOptions(snapshot, selection),
    resolveOptions: resolveListener,
    async setup(ctx, { initial, signal, onApplyConfig }) {
      const listener = new ConfiguredMicroListener(initial)
      const source = getMicroListenerOwner(ctx.registryClient)?.manage(ctx, listener)
        ?? fixedMicroSource(ctx, initial, listener)
      onApplyConfig({
        applyConfig(next, { signal, commit }) { return source.update(next, signal, commit) },
        dispose: source.dispose,
      })
      await source.update(initial, signal)
    },
  })
}
