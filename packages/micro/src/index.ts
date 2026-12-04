import { registry, type RegistrationRequest, type RegistryOptions, type RpcAddress } from '@ainess/registry-client'
import { registryServer } from '@ainess/registry-server'
import { waitForFiberActivation, watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { createMicroClient, createRegistryMicroClient } from './client.js'
import type { MicroClient, MicroOptions } from './client.js'
import { microControllers, type MicroControllerDirectoryOptions } from './controllers.js'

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

export interface MicroWithRegistryOptions extends Omit<MicroOptions, 'discovery'> {
  services?: RegistrationRequest['services']
  controllers?: MicroControllerDirectoryOptions
}

export interface MicroPluginOptions extends MicroWithRegistryOptions {
  registry: MicroRegistryOptions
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
  async apply(ctx: Context, { services, ...options }: Omit<MicroWithRegistryOptions, 'controllers'>) {
    await ctx.effect(async () => {
      const client = createRegistryMicroClient(ctx.registryClient, options)
      try {
        if (services !== undefined) ctx.provide('microServices', services)
        ctx.provide('micro', client)
      } catch (error) {
        await client.close()
        throw error
      }
      return () => client.close()
    }, 'micro')
  },
}

export function microWithRegistry(options: MicroWithRegistryOptions = {}) {
  return {
    name: 'micro-with-registry',
    inject: ['registryClient'],
    apply: (ctx: Context) => assembleMicro(ctx, options),
  }
}

export async function micro(
  ctx: Context,
  { registry: { host, port, listen = false, timeoutMs }, ...options }: MicroPluginOptions,
): Promise<void> {
  if (typeof listen !== 'boolean') throw new TypeError('registry.listen must be a boolean')
  await assembleMicro(ctx, options, { host, port, listen, timeoutMs })
}

async function assembleMicro(
  ctx: Context,
  { services, controllers, ...options }: MicroWithRegistryOptions,
  ownedRegistry?: MicroRegistryOptions,
): Promise<void> {
  let starting: Fiber | undefined
  let cancelled = false
  const cancel = () => {
    cancelled = true
    return starting?.dispose()
  }
  const unwatch = watchStartupInterruption(ctx, cancel)
  const existing = ownedRegistry === undefined ? ctx.registryClient : undefined
  const stopWatchingRegistry = existing && ctx.on('internal/service', (name) => {
    if (name === 'registryClient' && ctx.get(name) !== existing) return cancel()
  })

  try {
    if (ownedRegistry) {
      const { host, port, listen, timeoutMs } = ownedRegistry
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
    }

    starting = ctx.plugin(microClient, ownedRegistry ? options : { ...options, services })
    await starting.await()
    if (cancelled) return

    if (controllers !== undefined) {
      starting = ctx.plugin(microControllers(controllers))
      await waitForFiberActivation(ctx, starting)
      if (!cancelled && starting.uid === null) throw new Error('Micro controller directory was disposed during startup')
    }
  } finally {
    stopWatchingRegistry?.()
    unwatch()
  }
}
