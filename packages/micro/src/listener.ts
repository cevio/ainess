import type { RegistrationRequest } from '@ainess/registry-client'
import { RpcError, RpcServer, type RpcServerOptions } from '@ainess/rpc'
import type { Context } from '@deepseek-ai/cordis'
import { watchStartupInterruption } from './startup.js'

export interface MicroListenerOptions extends Omit<RpcServerOptions, 'methods' | 'signal'> {
  services?: RegistrationRequest['services']
  advertiseHost?: string
}

export const microListener = {
  name: 'micro-listener',
  inject: ['microControllers', 'registryClient'],
  async apply(ctx: Context, { services: listenerServices, advertiseHost, ...options }: MicroListenerOptions): Promise<void> {
    const services = ctx.get('microServices') ?? listenerServices
    if (services === undefined) throw new TypeError('micro.services is required to start a Micro listener')

    await ctx.effect(async () => {
      const methods = ctx.microControllers
      const registry = ctx.registryClient
      const { discovery } = registry
      const startup = new AbortController()
      const stopWatchingStartup = watchStartupInterruption(ctx, () => startup.abort())
      const stopWatchingServices = ctx.on('internal/service', (name) => {
        if (name === 'microControllers' && ctx.get(name) !== methods) startup.abort()
        if (name === 'registryClient' && ctx.get(name) !== registry) startup.abort()
      })

      let server: RpcServer | undefined
      let registration: RegistrationRequest | undefined
      const close = async () => {
        const listener = server
        const withdrawal = registration
        server = undefined
        registration = undefined
        try {
          if (withdrawal) await discovery.unregister(withdrawal)
        } finally {
          await listener?.close()
        }
      }

      try {
        server = await RpcServer.listen({ ...options, methods, signal: startup.signal })
        if (!startup.signal.aborted) {
          const { host, port } = server.address
          const address = { host: advertiseHost ?? host, port }
          const { registered } = await discovery.register({ ...address, services })
          registration = { ...address, services: registered }
        }
      } catch (error) {
        try {
          await close()
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Micro listener startup and cleanup failed', { cause: error })
        }
        const cancelled = startup.signal.aborted && error instanceof RpcError && error.code === 'CANCELLED'
        if (!cancelled) throw error
      } finally {
        stopWatchingStartup()
        stopWatchingServices()
      }

      if (startup.signal.aborted) await close()
      return close
    }, 'micro.listen()')
  },
}
