import { BlockList, isIPv4, isIPv6 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import type { RegistrationRequest, RegistryClient, RegistryDiscovery } from '@ainess/registry-client'
import { parseRegistration, prepareRegistryRegistration } from '@ainess/registry-shared'
import { RpcError, RpcServer, type RpcAddress, type RpcServerOptions } from '@ainess/rpc'
import { backoffDelay } from '@ainess/runtime'
import { isAbortFromSignal } from '@ainess/runtime/abort'
import { watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { internalIpV4 } from 'internal-ip'
import { isTemporaryRegistryError } from './registry-errors.js'

const benchmarking = new BlockList()
benchmarking.addSubnet('198.18.0.0', 15)
const ipv6Wildcard = new BlockList()
ipv6Wildcard.addAddress('::', 'ipv6')

export interface MicroServerOptions extends Omit<RpcServerOptions, 'host' | 'port'> {
  host?: string
  port?: number
  services: RegistrationRequest['services']
  registry: Pick<RegistryClient, 'localAddress'> & {
    readonly discovery: Pick<RegistryDiscovery, 'register' | 'unregister'>
  }
}

export interface MicroServer {
  readonly address: RpcAddress
  close(): Promise<void>
}

export interface MicroListenerOptions extends Omit<MicroServerOptions, 'methods' | 'signal' | 'services' | 'registry'> {
  services?: RegistrationRequest['services']
}

async function localIPv4(registryAddress?: string): Promise<string> {
  const routed = registryAddress?.replace(/^::ffff:/iu, '')
  if (routed && isIPv4(routed) && !routed.startsWith('127.') && !benchmarking.check(routed)) return routed

  const assigned = Object.values(networkInterfaces()).flatMap((addresses) =>
    addresses?.filter(({ family, internal }) => family === 'IPv4' && !internal).map(({ address }) => address) ?? [])
  if (!assigned.length) return '127.0.0.1'

  // Some VPN proxies put the default route on an unroutable benchmarking address.
  const candidates = [...new Set(assigned.filter((address) => !benchmarking.check(address)))]
  if (candidates.length === 1) return candidates[0]
  if (candidates.length > 1) {
    const preferred = await internalIpV4()
    if (preferred && candidates.includes(preferred)) return preferred
  }
  throw new RpcError('INVALID_ARGUMENT', 'Could not select a local IPv4 address. Set the listener host explicitly.')
}

function checkStartup(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new RpcError('CANCELLED', 'Micro listener startup cancelled', { cause: signal.reason })
  }
}

function cancelledBy(error: unknown, signal?: AbortSignal): boolean {
  return !!signal?.aborted && error instanceof RpcError
    && error.code === 'CANCELLED' && Object.is(error.cause, signal.reason)
}

type MicroServices = RegistrationRequest['services']

async function bindMicro(
  { host, port = 0, registry, signal, ...options }: Omit<MicroServerOptions, 'services'>,
) {
  checkStartup(signal)
  const { discovery, localAddress } = registry
  const bindHost = host === undefined ? (process.env.MICRO_HOST?.trim() || await localIPv4(localAddress)) : host
  const wildcard = bindHost === '' || bindHost === '0.0.0.0'
    || (isIPv6(bindHost) && ipv6Wildcard.check(bindHost, 'ipv6'))
  const registrationHost = wildcard ? await localIPv4(localAddress) : bindHost
  checkStartup(signal)
  const server = await RpcServer.listen({ ...options, host: bindHost, port, signal })
  let address: RpcAddress
  try {
    checkStartup(signal)
    address = server.address
  } catch (error) {
    await closeAfterFailure(error, () => server.close())
    throw error
  }
  const endpoint = { host: registrationHost, port: address.port }
  const registrations = new Map<string, 'registered' | 'withdrawal-uncertain'>()
  let closing: Promise<void> | undefined

  async function withdraw(services: MicroServices, queueSignal?: AbortSignal) {
    if (!services.length) return
    try {
      await discovery.unregister({ ...endpoint, services }, queueSignal && { queueSignal })
    } catch (error) {
      if (!cancelledBy(error, queueSignal)) {
        // Registry may have applied the withdrawal before the confirmation was lost.
        for (const service of services) registrations.set(service, 'withdrawal-uncertain')
      }
      throw error
    }
    for (const service of services) registrations.delete(service)
  }

  async function publish(request: RegistrationRequest, queueSignal?: AbortSignal) {
    const { registered } = await discovery.register(request, queueSignal && { queueSignal })
    for (const service of registered) registrations.set(service, 'registered')
    checkStartup(signal)
  }

  async function setServices(services: MicroServices | undefined, queueSignal?: AbortSignal): Promise<boolean> {
    checkStartup(signal)
    // Let Registry validate the full initial request, including explicit empty and invalid values.
    if (services !== undefined && !registrations.size) {
      await publish({ ...endpoint, services }, queueSignal)
      return true
    }

    const desired = new Set(services === undefined ? undefined : parseRegistration({ ...endpoint, services }).services)
    const removed = [...registrations.keys()].filter(service => !desired.has(service))
    const added = [...desired].filter(service => registrations.get(service) !== 'registered')
    // Prepare the replacement write before withdrawing any confirmed service IDs.
    const registration = added.length ? prepareRegistryRegistration({ ...endpoint, services: added }) : undefined
    if (removed.length) await withdraw(removed, queueSignal)

    checkStartup(signal)
    // A newer selection can replace this one while Registry confirms the withdrawal.
    if (queueSignal?.aborted) return false
    if (registration) await publish(registration, queueSignal)
    return true
  }

  const shutdown = async () => {
    try {
      await withdraw([...registrations.keys()])
    } finally {
      await server.close()
    }
  }
  const close = () => closing ??= Promise.resolve().then(shutdown)
  return { address, close, setServices }
}

async function closeAfterFailure(error: unknown, close: () => Promise<void>): Promise<void> {
  try {
    await close()
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], 'Micro listener startup and cleanup failed', { cause: error })
  }
}

export async function listenMicro({ services, ...options }: MicroServerOptions): Promise<MicroServer> {
  const { address, close, setServices } = await bindMicro(options)
  try {
    await setServices(services)
    return { address, close }
  } catch (error) {
    await closeAfterFailure(error, close)
    throw error
  }
}

export const microListener = {
  name: 'micro-listener',
  inject: ['microControllers', 'registryClient'],
  async apply(ctx: Context, { services: listenerServices, ...options }: MicroListenerOptions = {}): Promise<void> {
    const selected = () => ctx.get('microServices') ?? listenerServices
    let desired = selected()
    if (desired === undefined) throw new TypeError('micro.services is required to start a Micro listener')

    await ctx.effect(async () => {
      const methods = ctx.microControllers
      const registry = ctx.registryClient
      let binding: Awaited<ReturnType<typeof bindMicro>> | undefined
      let registered: MicroServices | undefined
      let needsUpdate = false
      let running: Promise<void> | undefined
      const startup = new AbortController()
      const { signal } = startup
      let changing: AbortController | undefined

      const interrupt = () => {
        startup.abort()
        changing?.abort()
      }
      const stopWatchingStartup = watchStartupInterruption(ctx, interrupt)
      const stopWatchingServices = ctx.on('internal/service', (name) => {
        if (name === 'microControllers' && ctx.get(name) !== methods) interrupt()
        if (name === 'registryClient' && ctx.get(name) !== registry) interrupt()
        if (name !== 'microServices' || signal.aborted) return
        const next = selected()
        if (next === desired) return
        desired = next
        changing?.abort()
        if (binding && !running) void refresh(true).catch(error => ctx.logger.error(error))
      })

      async function reconcile(retry: boolean) {
        let attempts = 0
        try {
          while (!signal.aborted && binding && (needsUpdate || registered !== desired)) {
            const services = desired
            needsUpdate = true
            const change = changing = new AbortController()
            try {
              if (await binding.setServices(services, change.signal)) {
                registered = services
                needsUpdate = false
              }
              attempts = 0
            } catch (error) {
              if (signal.aborted && (cancelledBy(error, signal) || cancelledBy(error, change.signal))) return
              if (!signal.aborted && change.signal.aborted) {
                attempts = 0
                continue
              }
              if (!retry || !isTemporaryRegistryError(error)) throw error
              const waiting = AbortSignal.any([signal, change.signal])
              try {
                await delay(backoffDelay(100, 1_000, attempts++), undefined, { signal: waiting, ref: false })
              } catch (error) {
                if (!isAbortFromSignal(error, waiting)) throw error
                attempts = 0
              }
            } finally {
              changing = undefined
            }
          }
        } finally {
          running = undefined
        }
      }

      const refresh = (retry: boolean) => running ??= Promise.resolve().then(() => reconcile(retry))
      const close = async () => {
        interrupt()
        stopWatchingServices()
        await running?.catch(() => {})
        await binding?.close()
      }

      try {
        binding = await bindMicro({ ...options, methods, registry, signal })
        await refresh(false)
        if (signal.aborted) await close()
        return close
      } catch (error) {
        const cancelled = cancelledBy(error, signal)
        await closeAfterFailure(error, close)
        if (!cancelled) throw error
        return close
      } finally {
        stopWatchingStartup()
      }
    }, 'micro.listen()')
  },
}
