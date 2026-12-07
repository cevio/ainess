import { lookup } from 'node:dns/promises'
import { isIP, SocketAddress } from 'node:net'
import { networkInterfaces } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { RpcError, type RpcAddress } from '@ainess/rpc'
import { isAbortFromSignal, waitForSignal } from '@ainess/runtime/abort'
import { captureFiberScope, waitForFiberActivation, watchStartupInterruption } from '@ainess/runtime/cordis'
import { Context, Inject, type Fiber, type FiberState } from '@deepseek-ai/cordis'
import { createRegistryMicroClient, type MicroClient } from './client.js'
import { checkMicroCancellation, ConfiguredMicroListener, serialMicroChanges } from './config-listener.js'
import type { ConfiguredMicroSource, MicroSource } from './config-listener.js'
import { stableRegistryClient } from './config-registry.js'
import { microControllers } from './controllers.js'
import type { MicroPluginOptions, MicroRegistryOptions } from './index.js'
import type { MicroListenerOptions } from './listener.js'
import { watchServiceIds } from './service-ids.js'

type Methods = MicroSource['methods']
const emptyMethods: Methods = []
const active: FiberState.ACTIVE = 2

interface ControllerGeneration {
  owner: Fiber
  methods: Methods
  ready: boolean
  retirement?: Promise<unknown>
}

interface Generation extends MicroSource {
  options: MicroPluginOptions
  server?: RegistryServer
  client: MicroClient
  controllers?: ControllerGeneration
}

interface ListenerScope {
  methods: Methods
  scopedServices?: () => MicroSource['services']
}

type GenerationResource = NonNullable<Generation['controllers' | 'client' | 'registry' | 'server']>

function resources(generation?: Partial<Generation>): (GenerationResource | undefined)[] {
  return [generation?.controllers, generation?.client, generation?.registry, generation?.server]
}

function sameRegistryAddress(left: MicroRegistryOptions, right: MicroRegistryOptions): boolean {
  return left.host === right.host && left.port === right.port
}

function registryHostLiteral(host: string): string {
  if (isIP(host) !== 6) return host
  const address = new SocketAddress({ address: host, family: 'ipv6' }).address
  return address.startsWith('::ffff:') && address.includes('.') ? address.slice(7) : address
}

function usesBoundRegistryHost(host: string, bound: string): boolean {
  const literal = registryHostLiteral(host)
  const listening = registryHostLiteral(bound)
  if (literal === listening) return true
  const address = literal === '0.0.0.0' ? '127.0.0.1' : literal === '::' ? '::1' : literal
  if (address === listening) return true
  const anyIPv4 = listening === '0.0.0.0'
  const anyIPv6 = listening === '::'
  const family = isIP(address)
  const ipv4 = family === 4
  if (!family || (!anyIPv6 && !(anyIPv4 && ipv4))) return false
  if (address === '::1' || (ipv4 && address.startsWith('127.'))) return true
  return Object.values(networkInterfaces()).some(interfaces => interfaces?.some(entry => entry.address === address))
}

async function targetsEmbeddedRegistry(host: string, bound: string, configured: string, signal: AbortSignal) {
  if (host === configured || usesBoundRegistryHost(host, bound)) return true
  if (isIP(host)) return false
  const addresses = await waitForSignal(lookup(host, { all: true }), signal)
  return addresses.some(({ address }) => usesBoundRegistryHost(address, bound))
}

function listeningAddress(server: RegistryServer | undefined): RpcAddress | undefined {
  try {
    return server?.address
  } catch (error) {
    if (!(error instanceof RpcError) || error.code !== 'UNAVAILABLE') throw error
    return undefined
  }
}

function clientOptions(
  { registry: _registry, controllers: _controllers, services: _services, ...options }: MicroPluginOptions,
) {
  return options
}

async function release(
  previous: Partial<Generation>, releaseReference: (resource: GenerationResource) => boolean,
  closeServer: (server: RegistryServer) => Promise<void> = server => server.close(),
): Promise<void> {
  const { controllers, client, registry, server } = previous
  try {
    if (controllers && releaseReference(controllers)) await controllers.owner.dispose()
  } finally {
    try {
      if (client && releaseReference(client)) await client.close()
    } finally {
      try {
        if (registry && releaseReference(registry)) await registry.close()
      } finally {
        if (server && releaseReference(server)) await closeServer(server)
      }
    }
  }
}

type ControllerChange = (controllers: ControllerGeneration) => Promise<unknown> | undefined

function waitForDrain<T>(drain: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return waitForSignal(drain, signal).catch((error: unknown) => {
    if (!isAbortFromSignal(error, signal)) throw error
    return undefined
  })
}

async function stageControllers(
  ctx: Context, candidate: Omit<Generation, 'methods'>, signal: AbortSignal,
  drainingSignal: AbortSignal, change: ControllerChange,
  previous?: Generation,
): Promise<ControllerGeneration> {
  const plugin = microControllers(candidate.options.controllers!)
  let scope = ctx.isolate('registryClient').isolate('micro').isolate('microControllers')
  if (candidate.services !== undefined || previous?.services !== undefined) scope = scope.isolate('microServices')
  if (candidate.server || previous?.server) scope = scope.isolate('registryServer')
  const outer = scope.plugin({
    name: 'micro-controller-candidate',
    apply(child: Context) {
      child.provide('registryClient', candidate.registry)
      child.provide('micro', candidate.client)
      if (candidate.services !== undefined) child.provide('microServices', candidate.services)
      if (candidate.server) child.provide('registryServer', candidate.server)
    },
  })
  const controllers: ControllerGeneration = { owner: outer, methods: emptyMethods, ready: false }
  try {
    await waitForSignal(waitForFiberActivation(ctx, outer), signal)
    signal.throwIfAborted()
    let controller: Fiber | undefined
    let draining: Promise<unknown> | undefined
    outer.ctx.on('internal/status', (fiber, previous) => {
      if (fiber !== controller?.ctx.fiber) return
      if (fiber.state === active) {
        controllers.ready = true
        controllers.methods = fiber.ctx.get('microControllers')!
        change(controllers)
      } else if (previous === active) {
        controllers.ready = false
        controllers.methods = emptyMethods
        draining = change(controllers)
      }
    })
    controller = outer.ctx.plugin({
      ...plugin,
      async apply(child: Context) {
        draining = undefined
        child.effect(() => async () => {
          if (draining) await waitForDrain(draining, drainingSignal)
          if (controllers.retirement) await waitForDrain(controllers.retirement, drainingSignal)
        }, 'micro.controller.drain()')
        await plugin.apply(child)
      },
    })
    await waitForSignal(waitForFiberActivation(ctx, controller), signal)
    signal.throwIfAborted()
    return controllers
  } catch (error) {
    await outer.dispose()
    throw error
  }
}

async function stage(
  ctx: Context, options: MicroPluginOptions, signal: AbortSignal,
  drainingSignal: AbortSignal, change: ControllerChange, previous?: Generation,
): Promise<Generation> {
  const opened: Partial<Generation> = {}
  try {
    const { registry: address } = options
    const previousAddress = previous?.options.registry
    const server = previous?.server
    const bound = listeningAddress(server)
    if (address.listen) {
      const sameBinding = bound && address.host === previousAddress?.host
        && (address.port === previousAddress.port || address.port === bound.port)
      opened.server = sameBinding ? server : await RegistryServer.listen(address, { signal })
    }
    const { timeoutMs } = address
    const sameEndpoint = previous && (opened.server ? opened.server === previous.server
      : !previous.server && sameRegistryAddress(address, previous.options.registry))
    const registry = opened.registry = sameEndpoint && timeoutMs === previous.options.registry.timeoutMs
      ? previous.registry
      : await RegistryClient.connect(opened.server?.address ?? address, { signal, timeoutMs })
    const outgoing = clientOptions(options)
    const reuseClient = previous?.registry === registry && isDeepStrictEqual(outgoing, clientOptions(previous.options))
    const client = opened.client = reuseClient
      ? previous.client
      : createRegistryMicroClient(registry, outgoing)
    signal.throwIfAborted()
    const candidate = { options, registry, client, server: opened.server, services: options.services }
    const controllerInject = Inject.resolve(options.controllers?.inject)
    const usesServiceIds = Object.hasOwn(controllerInject, 'microServices')
    const usesRegistryServer = Object.hasOwn(controllerInject, 'registryServer')
    if (usesServiceIds && previous?.services !== undefined && options.services === undefined) {
      throw new TypeError('Micro Controllers still require the configured microServices')
    }
    if (usesRegistryServer && previous?.server && !candidate.server) {
      throw new TypeError('Micro Controllers still require the embedded registryServer')
    }
    const reuseControllers = previous?.client === client
      && isDeepStrictEqual(previous.options.controllers, options.controllers)
      && (!usesServiceIds || isDeepStrictEqual(previous.services, options.services))
    const controllers = reuseControllers
      ? previous.controllers
      : options.controllers && await stageControllers(ctx, candidate, signal, drainingSignal, change, previous)
    return {
      ...candidate,
      controllers,
      get methods() { return controllers?.methods ?? emptyMethods },
    }
  } catch (error) {
    const retained = resources(previous)
    await release(opened, resource => !retained.includes(resource))
    checkMicroCancellation(error, signal)
    throw error
  }
}

export class MicroConfigRuntime {
  readonly enqueue = serialMicroChanges()
  readonly #listeners = new Map<ConfiguredMicroListener, ListenerScope>()
  readonly #methods: MicroSource['methods'][number][] = []
  readonly #references = new Map<GenerationResource, number>()
  readonly #ownedRegistries = new Map<RegistryServer, string>()
  readonly #retirements = new Set<Promise<void>>()
  readonly #draining = new AbortController()
  #providesControllers = false
  #current: Generation | undefined
  #unprovideServices: (() => Promise<void>) | undefined
  #unprovideRegistryServer: (() => Promise<void>) | undefined

  constructor(private readonly ctx: Context, private readonly switchTimeoutMs: number) {}

  async start(options: MicroPluginOptions, signal: AbortSignal): Promise<void> {
    const current = this.#current = await stage(this.ctx, options, signal,
      this.#draining.signal, this.#controllersChanged)
    this.#retain(current)
    const client: MicroClient = {
      request: (...options) => this.#current!.client.request(...options),
      stream: (...options) => this.#current!.client.stream(...options),
      close: () => this.#current!.client.close(),
    }
    this.ctx.provide('registryClient', stableRegistryClient(() => this.#current!.registry, {
      mount: (ctx, options) => this.installFixed(ctx, options),
      manage: (ctx, listener) => this.manageListener(ctx, listener),
    }))
    this.ctx.provide('micro', client)
    if (current.services !== undefined) this.#unprovideServices = this.ctx.reflect.provide('microServices', current.services)
    this.#provideControllers(current)
    if (current.server) this.#unprovideRegistryServer = this.ctx.reflect.provide('registryServer', current.server)
  }

  async replace(options: MicroPluginOptions, signal: AbortSignal, commit: () => void): Promise<void> {
    const previous = this.#current!
    const timeout = AbortSignal.timeout(this.switchTimeoutMs)
    const startup = AbortSignal.any([signal, timeout])
    let stagedGeneration: Generation | undefined
    let accepted = false
    try {
      await this.#verifyExternalRegistry(options.registry, startup)
      const next = stagedGeneration = await stage(this.ctx, options, startup, this.#draining.signal,
        this.#controllersChanged, previous)
      this.#retain(next)
      const errors = await this.enqueue(async () => {
        startup.throwIfAborted()
        const staged: Awaited<ReturnType<ConfiguredMicroListener['prepare']>>[] = []
        let undoControllerProvision: (() => Promise<void>) | undefined
        try {
          for (const [listener, scope] of this.#listeners) {
            staged.push(await listener.prepare(this.#listenerSource(next, scope), startup))
          }
          const check = () => {
            startup.throwIfAborted()
            if (next.controllers !== previous.controllers && next.controllers?.ready === false) {
              throw new Error('Micro controller candidate is no longer ready')
            }
            for (const candidate of staged) candidate.check()
          }
          check()
          undoControllerProvision = this.#provideControllers(next)
          if (undoControllerProvision) check()
        } catch (error) {
          await Promise.allSettled([undoControllerProvision?.(), ...staged.map(change => change.rollback())])
          throw error
        }
        const retired = staged.map(change => change.commit())
        const drain = Promise.allSettled(retired.map(change => change.drain))
        const retirement = Promise.allSettled(retired.map(change => change.retire))
        if (previous.controllers && previous.controllers !== next.controllers) previous.controllers.retirement = drain
        this.#current = next
        accepted = true
        const failures: PromiseRejectedResult[] = []
        let pending: Promise<PromiseSettledResult<void>[]> | undefined
        try {
          commit()
          const publication = this.publish(previous, next)
          failures.push(...publication.failures)
          pending = publication.pending
        } catch (reason) {
          failures.push({ status: 'rejected', reason })
        }
        this.#retire(previous, drain, retirement, pending)
        return [...await retirement, ...failures]
      })
      verifyCleanup(errors)
    } catch (error) {
      if (isAbortFromSignal(error, timeout)) {
        throw new Error(`Micro configuration switch timed out after ${this.switchTimeoutMs} ms`, { cause: error })
      }
      throw error
    } finally {
      if (!accepted && stagedGeneration) await this.#release(stagedGeneration)
    }
  }

  async #verifyExternalRegistry(address: MicroRegistryOptions, signal: AbortSignal): Promise<void> {
    if (address.listen) return
    for (const [server, configuredHost] of this.#ownedRegistries) {
      const bound = listeningAddress(server)
      if (bound?.port === address.port
        && await targetsEmbeddedRegistry(address.host, bound.host, configuredHost, signal)
        && listeningAddress(server)) {
        throw new TypeError('The external Registry must be separate from the embedded Registry being retired')
      }
    }
  }

  #retain(generation: Generation): void {
    if (generation.server) this.#ownedRegistries.set(generation.server, generation.options.registry.host)
    for (const resource of resources(generation)) {
      if (resource) this.#references.set(resource, (this.#references.get(resource) ?? 0) + 1)
    }
  }

  #release(generation: Generation): Promise<void> {
    // A newer generation can retire before an earlier, still-draining generation that shared its resources.
    return release(generation, resource => {
      const count = this.#references.get(resource)!
      if (count > 1) {
        this.#references.set(resource, count - 1)
        return false
      }
      this.#references.delete(resource)
      return true
    }, async server => {
      try {
        await server.close()
      } finally {
        this.#ownedRegistries.delete(server)
      }
    })
  }

  #retire(
    generation: Generation, drain: Promise<PromiseSettledResult<unknown>[]>,
    registrations: Promise<unknown>, pending?: Promise<PromiseSettledResult<void>[]>,
  ): void {
    const task = (async () => {
      try {
        const [calls, publication] = await Promise.all([
          waitForDrain(drain, this.#draining.signal), pending, registrations,
        ])
        verifyCleanup([...(calls ?? []), ...(publication ?? [])])
      } finally {
        await this.#release(generation)
      }
    })().catch(error => this.ctx.logger.error(error)).finally(() => { this.#retirements.delete(task) })
    this.#retirements.add(task)
  }

  private publish(previous: Generation, next: Generation) {
    this.#updateMethods(next.methods)
    const changes: (() => void | Promise<void>)[] = []
    const { services } = next
    if (services !== undefined && previous.services !== undefined) {
      changes.push(() => this.ctx.set('microServices', services))
    }
    const { server } = next
    if (previous.server !== server) {
      if (this.#unprovideRegistryServer) changes.push(this.#unprovideRegistryServer)
      this.#unprovideRegistryServer = undefined
      if (server) changes.push(() => {
        this.#unprovideRegistryServer = this.ctx.reflect.provide('registryServer', server)
      })
    }
    if (services === undefined) {
      if (this.#unprovideServices) changes.push(this.#unprovideServices)
      this.#unprovideServices = undefined
    } else if (previous.services === undefined) {
      changes.push(() => { this.#unprovideServices = this.ctx.reflect.provide('microServices', services) })
    } else if (!isDeepStrictEqual(previous.services, services)) {
      changes.push(() => this.ctx.reflect.notify(['microServices']))
    }
    const failures: PromiseRejectedResult[] = []
    const pending: Promise<void>[] = []
    for (const change of changes) {
      try {
        const finishing = change()
        if (finishing) pending.push(finishing)
      } catch (reason) {
        failures.push({ status: 'rejected', reason })
      }
    }
    return { failures, pending: Promise.allSettled(pending) }
  }

  #updateMethods(methods: MicroSource['methods']): void {
    this.#methods.length = 0
    for (const method of methods) this.#methods.push(method)
  }

  #provideControllers(generation: Generation): (() => Promise<void>) | undefined {
    if (this.#providesControllers || !generation.controllers) return
    this.#updateMethods(generation.methods)
    const unprovide = this.ctx.reflect.provide('microControllers', this.#methods)
    this.#providesControllers = true
    return () => {
      this.#providesControllers = false
      this.#updateMethods(emptyMethods)
      return unprovide()
    }
  }

  #listenerSource(generation: Generation, { methods, scopedServices }: ListenerScope): MicroSource {
    const ownMethods = methods === this.#methods
    return {
      registry: generation.registry,
      get methods() { return ownMethods ? generation.methods : methods },
      services: scopedServices ? scopedServices() : generation.services,
    }
  }

  #controllersChanged = (controllers: ControllerGeneration): Promise<unknown> | undefined => {
    if (this.#current?.controllers !== controllers) return
    this.#updateMethods(controllers.methods)
    return Promise.all([...this.#listeners].flatMap(([listener, scope]) =>
      scope.methods === this.#methods ? [listener.replaceMethods(controllers.methods)] : []))
  }

  private manageListener(ctx: Context, listener: ConfiguredMicroListener): ConfiguredMicroSource {
    const scope: ListenerScope = { methods: ctx.microControllers }
    if (ctx[Context.isolate].microServices !== this.ctx[Context.isolate].microServices) {
      scope.scopedServices = () => ctx.get('microServices')
    }
    const update = (options: MicroListenerOptions | undefined, signal: AbortSignal, commit?: () => void) =>
      this.#attach(listener, scope, signal, options, commit)
    const lifetime = new AbortController()
    const stopWatching = scope.scopedServices
      && watchServiceIds(ctx, lifetime.signal, signal => update(undefined, signal))
    return {
      update,
      dispose: async () => {
        lifetime.abort()
        listener.interrupt()
        await stopWatching?.()
        await this.detach(listener)
      },
    }
  }

  async #attach(
    listener: ConfiguredMicroListener, scope: ListenerScope, signal: AbortSignal,
    options?: MicroListenerOptions, commit?: () => void,
  ): Promise<void> {
    const { retire, drain } = await this.enqueue(async () => {
      signal.throwIfAborted()
      const staged = await listener.prepare(this.#listenerSource(this.#current!, scope), signal, options)
      let accepted = false
      try {
        staged.check()
        const retired = staged.commit()
        accepted = true
        this.#listeners.set(listener, scope)
        commit?.()
        const drain = Promise.allSettled([retired.drain])
        const retire = await Promise.allSettled([retired.retire])
        return { drain, retire }
      } catch (error) {
        if (!accepted) await staged.rollback()
        throw error
      }
    })
    verifyCleanup([...retire, ...(await waitForDrain(drain, signal) ?? [])])
  }

  detach(listener: ConfiguredMicroListener): Promise<void> {
    listener.interrupt()
    return this.enqueue(async () => {
      this.#listeners.delete(listener)
      await listener.close()
    })
  }

  private async installFixed(ctx: Context, options: MicroListenerOptions): Promise<void> {
    const source = this.manageListener(ctx, new ConfiguredMicroListener(options))
    const startup = new AbortController()
    const scope = captureFiberScope(ctx)
    const interrupt = () => startup.abort()
    const stopWatching = watchStartupInterruption(ctx, interrupt)
    const stopDependencies = ctx.on('internal/service', key => {
      if (Object.hasOwn(ctx.fiber.inject, key) && !scope.isCurrent()) interrupt()
    })
    try {
      await ctx.effect(async () => {
        await source.update(options, startup.signal)
        return source.dispose
      }, 'micro.listen()')
    } catch (error) {
      await source.dispose()
      if (!isAbortFromSignal(error, startup.signal)) throw error
    } finally {
      stopWatching()
      await stopDependencies()
    }
  }

  async close(): Promise<void> {
    for (const listener of this.#listeners.keys()) listener.interrupt()
    try {
      verifyCleanup(await Promise.allSettled([...this.#listeners.keys()].map(listener => this.detach(listener))))
    } finally {
      // Close the listening peers before releasing the generations held by their retired calls.
      this.#draining.abort()
      try {
        await Promise.all(this.#retirements)
      } finally {
        if (this.#current) await this.#release(this.#current)
      }
    }
  }
}

function verifyCleanup(results: PromiseSettledResult<unknown>[]): void {
  const errors = results.filter(result => result.status === 'rejected')
  if (errors.length === 1) throw errors[0].reason
  if (errors.length > 1) throw new AggregateError(errors.map(error => error.reason), 'Micro cleanup failed')
}
