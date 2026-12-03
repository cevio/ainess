import { BlockList, isIPv4, isIPv6 } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { RegistrationRequest, RegistryClient } from '@ainess/registry-client'
import { RpcError, RpcServer, type RpcAddress, type RpcServerOptions } from '@ainess/rpc'
import type { Context } from '@deepseek-ai/cordis'
import { internalIpV4 } from 'internal-ip'
import { watchStartupInterruption } from './startup.js'

const benchmarking = new BlockList()
benchmarking.addSubnet('198.18.0.0', 15)
const ipv6Wildcard = new BlockList()
ipv6Wildcard.addAddress('::', 'ipv6')

export interface MicroServerOptions extends Omit<RpcServerOptions, 'host' | 'port'> {
  host?: string
  port?: number
  services: RegistrationRequest['services']
  registry: Pick<RegistryClient, 'discovery' | 'localAddress'>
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
  const preferred = await internalIpV4()
  if (preferred && candidates.includes(preferred)) return preferred
  if (candidates.length === 1) return candidates[0]
  throw new RpcError('INVALID_ARGUMENT', 'Could not select a local IPv4 address. Set the listener host explicitly.')
}

function checkStartup(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new RpcError('CANCELLED', 'Micro listener startup cancelled', { cause: signal.reason })
  }
}

export async function listenMicro(
  { host, port = 0, services, registry, signal, ...options }: MicroServerOptions,
): Promise<MicroServer> {
  checkStartup(signal)
  const { discovery, localAddress } = registry
  const bindHost = host ?? (process.env.MICRO_HOST?.trim() || await localIPv4(localAddress))
  const wildcard = bindHost === '' || bindHost === '0.0.0.0'
    || (isIPv6(bindHost) && ipv6Wildcard.check(bindHost, 'ipv6'))
  const registrationHost = wildcard ? await localIPv4(localAddress) : bindHost
  checkStartup(signal)
  const server = await RpcServer.listen({ ...options, host: bindHost, port, signal })
  let registration: RegistrationRequest | undefined
  let closing: Promise<void> | undefined
  const shutdown = async () => {
    try {
      if (registration) await discovery.unregister(registration)
    } finally {
      await server.close()
    }
  }
  const close = () => closing ??= shutdown()

  try {
    checkStartup(signal)
    const address = server.address
    const endpoint = { host: registrationHost, port: address.port }
    checkStartup(signal)
    const { registered } = await discovery.register({ ...endpoint, services })
    registration = { ...endpoint, services: registered }
    checkStartup(signal)
    return { address, close }
  } catch (error) {
    try {
      await close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Micro listener startup and cleanup failed', { cause: error })
    }
    throw error
  }
}

export const microListener = {
  name: 'micro-listener',
  inject: ['microControllers', 'registryClient'],
  async apply(ctx: Context, { services: listenerServices, ...options }: MicroListenerOptions = {}): Promise<void> {
    const services = ctx.get('microServices') ?? listenerServices
    if (services === undefined) throw new TypeError('micro.services is required to start a Micro listener')

    await ctx.effect(async () => {
      const methods = ctx.microControllers
      const registry = ctx.registryClient
      const startup = new AbortController()
      const stopWatchingStartup = watchStartupInterruption(ctx, () => startup.abort())
      const stopWatchingServices = ctx.on('internal/service', (name) => {
        if (name === 'microControllers' && ctx.get(name) !== methods) startup.abort()
        if (name === 'registryClient' && ctx.get(name) !== registry) startup.abort()
      })

      try {
        const server = await listenMicro({
          ...options, services, methods, registry, signal: startup.signal,
        })
        if (startup.signal.aborted) await server.close()
        else return server.close
      } catch (error) {
        const cancelled = startup.signal.aborted && error instanceof RpcError && error.code === 'CANCELLED'
        if (!cancelled) throw error
      } finally {
        stopWatchingStartup()
        stopWatchingServices()
      }
      return () => {}
    }, 'micro.listen()')
  },
}
