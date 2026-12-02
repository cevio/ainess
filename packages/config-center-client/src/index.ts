import type { RegistryClient } from '@ainess/registry-client'
import { RpcError, type RpcAddress } from '@ainess/rpc'
import type { Context, Fiber, FiberState, Plugin } from '@deepseek-ai/cordis'
import { configCenterServiceId, encodeConfigWatchRequest, type ConfigSnapshot, type ConfigSubscription } from './protocol.js'
import { startWatch } from './watch.js'

export { readConfigValue } from './protocol.js'
export type { ConfigPath, ConfigSnapshot, ConfigSubscription, ConfigValue } from './protocol.js'
export type { WatchedConfig } from './watch.js'

// Cordis exposes FiberState as a const enum in its declarations only.
const loading: FiberState.LOADING = 1

export interface WatchConfigOptions<T> {
  address?: RpcAddress
  subscriptions: readonly ConfigSubscription[]
  parse: (snapshot: ConfigSnapshot) => T
  initialTimeoutMs?: number
  idleTimeoutMs?: number
  onError?: (error: unknown) => void
}

function interval(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError(name + ' must be an integer from 1 to 2147483647')
  }
  return value
}

export function watchConfig<T>(serviceKey: string, options: WatchConfigOptions<T>): Plugin.Object<void> {
  if (typeof serviceKey !== 'string' || !serviceKey.trim()) throw new TypeError('Expected a configuration service key')
  if (typeof options.parse !== 'function') throw new TypeError('Expected a configuration parser')
  const address = options.address && { ...options.address }
  if (address && (typeof address.host !== 'string' || !address.host.trim()
    || !Number.isInteger(address.port) || address.port < 1 || address.port > 65_535)) {
    throw new TypeError('Expected a configuration address with a host and a port from 1 to 65535')
  }
  const request = encodeConfigWatchRequest({ subscriptions: options.subscriptions })
  const initialTimeoutMs = interval('initialTimeoutMs', options.initialTimeoutMs ?? 5000)
  const idleTimeoutMs = interval('idleTimeoutMs', options.idleTimeoutMs ?? 30_000)
  const { parse, onError } = options
  return {
    name: serviceKey,
    inject: address ? [] : ['registryClient'],
    async apply(ctx: Context) {
      const registry: RegistryClient | undefined = address ? undefined : ctx.registryClient
      const resolveAddress = async (signal: AbortSignal): Promise<RpcAddress> => {
        if (address) return address
        const selected = await registry?.discovery.pick({ service: configCenterServiceId }, { signal })
        if (!selected) throw new RpcError('UNAVAILABLE', 'Registry has no configuration center instance')
        return selected
      }
      const lifecycle = new AbortController()
      let interrupted = false
      const interrupt = () => {
        interrupted = true
        lifecycle.abort()
      }
      const owners = new Set<Fiber>()
      for (let fiber = ctx.fiber; !owners.has(fiber); fiber = fiber.parent.fiber) owners.add(fiber)
      // A pending Cordis startup may wait for apply() before draining its effects.
      const stopDisposal = ctx.on('internal/plugin', (fiber) => {
        if (fiber.uid === null && owners.has(fiber)) interrupt()
      })
      const stopRegistryChange = registry && ctx.on('internal/service', (name) => {
        if (name === 'registryClient' && ctx.get(name) !== registry) interrupt()
      })
      const stopUpdates = [...owners].filter((fiber) => fiber.state === loading).map((fiber) =>
        fiber.ctx.on('internal/update', (_config, next) => {
          // A restart updates the epoch before Cordis can unload the pending activation.
          const epoch = fiber['_runner'].epoch
          const updating = next()
          if (fiber['_runner'].epoch !== epoch) interrupt()
          return updating
        }),
      )
      const report = (error: unknown) => {
        try {
          if (onError) void Promise.resolve(onError(error)).catch(() => {})
          else ctx.logger.warn('Configuration watch %s: %s', serviceKey, error instanceof Error ? error.message : error)
        } catch {
          // Observers do not own the connection or the active configuration.
        }
      }
      const watch = startWatch({ resolveAddress, request, parse, initialTimeoutMs, idleTimeoutMs, report }, lifecycle)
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
        if (!interrupted) throw error
      } finally {
        stopRegistryChange?.()
        stopDisposal()
        for (const stop of stopUpdates) stop()
      }
    },
  }
}
