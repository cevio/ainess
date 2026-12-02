import { registry, type RegistrationRequest, type RegistryOptions, type RpcAddress } from '@ainess/registry-client'
import { registryServer } from '@ainess/registry-server'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { createMicroClient } from './client.js'
import type { MicroClient, MicroOptions } from './client.js'
import { microControllers, type MicroControllerDirectoryOptions } from './controllers.js'
import { waitForControllerActivation, watchStartupInterruption } from './startup.js'

export { createMicroClient }
export {
  listenMicro, microListener, type MicroListenerOptions, type MicroServer, type MicroServerOptions,
} from './listener.js'
export type {
  MicroCircuitBreakerOptions, MicroClient, MicroDiscovery, MicroOptions, MicroStreamOptions, MicroTimingEvent,
} from './client.js'

export interface MicroRegistryOptions extends RpcAddress, Omit<RegistryOptions, 'address'> {
  listen?: boolean
}

export interface MicroPluginOptions extends Omit<MicroOptions, 'discovery'> {
  registry: MicroRegistryOptions
  services?: RegistrationRequest['services']
  controllers?: MicroControllerDirectoryOptions
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly micro: MicroClient
    readonly microServices: RegistrationRequest['services']
  }
}

const microClient = {
  name: 'micro-client',
  inject: ['registryClient'],
  async apply(ctx: Context, options: Omit<MicroOptions, 'discovery'>) {
    await ctx.effect(async () => {
      const client = createMicroClient({ ...options, discovery: ctx.registryClient.discovery })
      try {
        ctx.provide('micro', client)
      } catch (error) {
        await client.close()
        throw error
      }
      return () => client.close()
    }, 'micro')
  },
}

export async function micro(
  ctx: Context,
  { registry: { host, port, listen = false, timeoutMs }, services, controllers, ...options }: MicroPluginOptions,
): Promise<void> {
  if (typeof listen !== 'boolean') throw new TypeError('registry.listen must be a boolean')

  let starting: Fiber | undefined
  let cancelled = false
  const unwatch = watchStartupInterruption(ctx, () => {
    cancelled = true
    return starting?.dispose()
  })

  try {
    const address = { host, port }
    if (listen) {
      starting = ctx.plugin(registryServer, address)
      await starting.await()
      if (cancelled) return
    }

    starting = ctx.plugin({
      name: 'micro-registry',
      inject: listen ? ['registryServer'] : [],
      apply(child: Context) {
        if (services !== undefined) child.provide('microServices', services)
        return registry(child, { address: listen ? child.registryServer.address : address, timeoutMs })
      },
    })
    await starting.await()
    if (cancelled) return

    starting = ctx.plugin(microClient, options)
    await starting.await()
    if (cancelled) return

    if (controllers !== undefined) {
      starting = ctx.plugin(microControllers(controllers))
      await waitForControllerActivation(ctx, starting)
      if (!cancelled && starting.uid === null) throw new Error('Micro controller directory was disposed during startup')
    }
  } finally {
    unwatch()
  }
}
