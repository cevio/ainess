import type { RegistryClient } from '@ainess/registry-client'
import { prepareRpcDialAddress, rpcAddressKey, RpcError, type RpcAddress } from '@ainess/rpc'
import { isTimerDelay } from '@ainess/runtime'
import { watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import {
  configCenterServiceId, prepareConfigWatchRequest, type ConfigSnapshot, type ConfigSubscription,
} from './protocol.js'
import { configWatchSource } from './watch-source.js'
import { startWatch } from './watch.js'

export { readConfigValue } from './protocol.js'
export type { ConfigPath, ConfigSnapshot, ConfigSubscription, ConfigValue } from './protocol.js'
export type { WatchedConfig } from './watch.js'

export interface WatchConfigOptions<T> {
  address?: RpcAddress
  subscriptions: readonly ConfigSubscription[]
  parse: (snapshot: ConfigSnapshot) => T
  initialTimeoutMs?: number
  idleTimeoutMs?: number
  onError?: (error: unknown) => void
}

function interval(name: string, value: number): number {
  if (!isTimerDelay(value)) {
    throw new RangeError(name + ' must be an integer from 1 to 2147483647')
  }
  return value
}

export function watchConfig<T>(serviceKey: string, options: WatchConfigOptions<T>): Plugin.Object<void> {
  if (typeof serviceKey !== 'string' || !serviceKey.trim()) throw new TypeError('Expected a configuration service key')
  const { parse, address: configuredAddress, subscriptions, onError,
    initialTimeoutMs: initial = 5000, idleTimeoutMs: idle = 30_000 } = options
  if (typeof parse !== 'function') throw new TypeError('Expected a configuration parser')
  const address = configuredAddress === undefined ? undefined : prepareRpcDialAddress(configuredAddress)
  const request = prepareConfigWatchRequest({ subscriptions })
  const initialTimeoutMs = interval('initialTimeoutMs', initial)
  const idleTimeoutMs = interval('idleTimeoutMs', idle)
  return {
    name: serviceKey,
    inject: address ? [] : ['registryClient'],
    async apply(ctx: Context) {
      const target: { address: RpcAddress, registry?: undefined } | { address?: undefined, registry: RegistryClient }
        = address ? { address } : { registry: ctx.registryClient }
      const { registry } = target
      const resolveAddress = async (signal: AbortSignal): Promise<RpcAddress> => {
        if (target.address) return target.address
        const selected = await target.registry.discovery.pick({ service: configCenterServiceId }, { signal })
        if (!selected) throw new RpcError('UNAVAILABLE', 'Registry has no configuration center instance')
        return selected
      }
      const lifecycle = new AbortController()
      const interrupted = new DOMException('Configuration watch startup interrupted', 'AbortError')
      const interrupt = () => lifecycle.abort(interrupted)
      // A pending Cordis startup may wait for apply() before draining its effects.
      const stopStartupInterruption = watchStartupInterruption(ctx, interrupt)
      const stopRegistryChange = registry && ctx.on('internal/service', (name) => {
        if (name === 'registryClient' && ctx.get(name) !== registry) interrupt()
      })
      const report = (error: unknown) => {
        try {
          if (onError) void Promise.resolve(onError(error)).catch(() => {})
          else ctx.logger.warn('Configuration watch %s: %s', serviceKey, error instanceof Error ? error.message : error)
        } catch {
          // Observers do not own the connection or the active configuration.
        }
      }
      const identity = target.address ? rpcAddressKey(target.address) : target.registry
      const source = configWatchSource(ctx.root, identity, { resolveAddress, request, idleTimeoutMs })
      const watch = startWatch({ parse, initialTimeoutMs, report }, lifecycle, source)
      ctx.effect(() => async () => {
        lifecycle.abort()
        await watch.closed
      })
      try {
        const current = await watch.ready
        lifecycle.signal.throwIfAborted()
        ctx.provide(serviceKey, current)
      } catch (error) {
        lifecycle.abort()
        await watch.closed
        if (error !== interrupted) throw error
      } finally {
        stopRegistryChange?.()
        stopStartupInterruption()
      }
    },
  }
}
