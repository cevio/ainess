import { addAbortListener } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbortFromSignal, waitForSignal } from '@ainess/runtime/abort'
import { waitForFiberActivation, watchStartupInterruption } from '@ainess/runtime/cordis'
import { Context, Service, type Disposable, type Plugin } from '@deepseek-ai/cordis'
import type Koa from 'koa'
import { adapterAccess, adapterFallbacks, startListener, type HttpAdapterAccess } from './adapter-access.js'
import { startConfiguredServiceListener } from './config-listener.js'
import {
  http, type HttpHandler, type HttpListenerOptions, type HttpMethod, type HttpOptions, type HttpRouteMiddleware,
  type HttpUpgradeHandler,
} from './index.js'
import { getHttpRequestSignal } from './request-signal.js'
import { composeMiddleware, registerRoute, type RouteOptions } from './route.js'

interface RoutingGeneration {
  readonly scope: symbol
  readonly access: HttpAdapterAccess
  readonly upgradeOrder: Map<symbol, number>
  readonly requests: Map<Promise<unknown>, ServerResponse>
}

type Detach = () => void | Promise<void>
type Bindings = Map<RoutingGeneration, Detach>
const generationKey = 'httpConfigRoutingGeneration'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** @internal Switched only inside the configured HTTP provider. */
    readonly httpConfigRoutingGeneration: RoutingGeneration
  }
}

export class ConfiguredHttp extends http {
  private readonly sharedMiddleware = new Map<symbol, Koa.Middleware>()
  private readonly requestChains = new WeakMap<IncomingMessage, Koa.Middleware>()
  private readonly sharedUpgrades = new Map<symbol, { order: number, handle: HttpUpgradeHandler }>()
  private readonly sharedRoutes = new Map<Bindings, (generation: RoutingGeneration) => Detach>()
  private sharedChain: Koa.Middleware = (_request, next) => next()
  private pendingGeneration?: RoutingGeneration
  private nextUpgradeOrder = 0

  constructor(ctx: Context, private readonly owner: Context, private readonly switchTimeoutMs: number) {
    super(ctx)
    owner.on('internal/service', name => {
      if (name === generationKey && this.pendingGeneration === this.activeGeneration) {
        this.pendingGeneration = undefined
      }
    })
  }

  private get activeGeneration() {
    return this.owner.get(generationKey)
  }

  readonly target: Plugin.Object<HttpOptions> = {
    name: 'http route generation',
    apply: async (ctx, options) => {
      const scope = ctx.isolate('http')
      const loading = scope.plugin(async child => {
        const native = new http(child, options)
        const access = native[adapterAccess]()
        const generation: RoutingGeneration = {
          scope: child[Context.isolate].http,
          access,
          upgradeOrder: new Map(),
          requests: new Map(),
        }
        child.effect(() => access.claim({
          address: () => this.address(), refreshUpgrade() {},
        }), 'http route ingress address')
        child.effect(() => () => this.detachRoutes(generation), 'http configured route bindings')
        access.onUpgradeChange((id, registered) => {
          if (registered) generation.upgradeOrder.set(id, this.nextUpgradeOrder++)
          else generation.upgradeOrder.delete(id)
          if (this.activeGeneration === generation) this[adapterAccess]().refreshUpgrade()
        })
        await native[Service.init]()
        native.use((request, next) => {
          const chain = this.requestChains.get(request.req) ?? this.sharedChain
          return chain(request, next)
        })
        child.provide(generationKey, generation)
      })
      const unwatch = watchStartupInterruption(ctx, () => loading.dispose())
      const timeout = this.activeGeneration && AbortSignal.timeout(this.switchTimeoutMs)
      try {
        await waitForSignal(waitForFiberActivation(ctx, loading), timeout)
      } catch (error) {
        if (!isAbortFromSignal(error, timeout)) throw error
        await loading.dispose()
        throw new Error(`HTTP route update timed out after ${this.switchTimeoutMs} ms`, { cause: error })
      } finally {
        unwatch()
      }
    },
  }

  preparePublish(generation: RoutingGeneration, signal: AbortSignal): void {
    this.pendingGeneration = generation
    try {
      for (const [bindings, attach] of this.sharedRoutes) bindings.set(generation, attach(generation))
      this[adapterAccess]().refreshUpgrade()
      signal.throwIfAborted()
    } catch (error) {
      this.pendingGeneration = undefined
      this[adapterAccess]().refreshUpgrade()
      throw error
    }
  }

  async waitForDrain(generation: RoutingGeneration, signal: AbortSignal): Promise<void> {
    if (!generation.requests.size) return
    const timeout = AbortSignal.timeout(this.switchTimeoutMs)
    try {
      await waitForSignal(Promise.allSettled(generation.requests.keys()), AbortSignal.any([signal, timeout]))
    } catch (error) {
      if (!isAbortFromSignal(error, timeout)) throw error
      for (const response of generation.requests.values()) {
        if (!response.writableFinished) response.destroy()
      }
    }
  }

  private detachRoutes(generation: RoutingGeneration) {
    if (this.pendingGeneration === generation) this.pendingGeneration = undefined
    const removals = []
    for (const bindings of this.sharedRoutes.keys()) {
      const remove = bindings.get(generation)
      bindings.delete(generation)
      if (remove) removals.push(remove())
    }
    return Promise.all(removals).then(() => {})
  }

  private readonly dispatch: HttpHandler = async (request, response) => {
    const generation = this.activeGeneration
    if (!generation) {
      response.writeHead(503, { connection: 'close' }).end()
      return
    }
    this.requestChains.set(request, this.sharedChain)
    const complete = new Promise<void>(resolve => {
      // Reuse the listener's close notification when the adapter passes through the request context.
      const signal = getHttpRequestSignal()
      const finish = () => {
        response.off('finish', finish)
        if (subscription) subscription[Symbol.dispose]()
        else response.off('close', finish)
        resolve()
      }
      const subscription = signal && addAbortListener(signal, finish)
      response.once('finish', finish)
      if (!signal) response.once('close', finish)
    })
    const handled = Promise.resolve().then(() => generation.access.handle(request, response))
    const settled = Promise.allSettled([handled, complete])
    const fallback = adapterFallbacks.get(request)
    let tracked: Promise<unknown> = settled
    if (fallback) {
      let handoff = () => {}
      const transferred = new Promise<void>(resolve => { handoff = resolve })
      const pending = Promise.race([settled, transferred])
      tracked = pending
      adapterFallbacks.set(request, (request, response) => {
        // Koa has finished its middleware. The listener owns the remainder of this response.
        generation.requests.delete(pending)
        handoff()
        return fallback(request, response)
      })
    }
    generation.requests.set(tracked, response)
    void tracked.then(() => generation.requests.delete(tracked))
    try {
      await handled
    } finally {
      this.requestChains.delete(request)
    }
  }

  override use(middleware: Koa.Middleware): void {
    if (typeof middleware !== 'function') throw new TypeError('HTTP middleware must be a function')
    const id = Symbol()
    this.ctx.effect(() => {
      this.sharedMiddleware.set(id, middleware)
      this.sharedChain = composeMiddleware([...this.sharedMiddleware.values()])
      return () => {
        this.sharedMiddleware.delete(id)
        this.sharedChain = composeMiddleware([...this.sharedMiddleware.values()])
      }
    }, 'http.use()')
  }

  override [registerRoute](
    method: HttpMethod, path: string, handle: HttpRouteMiddleware, options?: RouteOptions,
  ): Disposable<void | Promise<void>> {
    const caller = this.ctx
    return caller.effect(() => {
      const bindings: Bindings = new Map()
      const attach = (generation: RoutingGeneration) =>
        caller.isolate('http', generation.scope).get('http')![registerRoute](method, path, handle, options)
      try {
        // Listener observers can register routes synchronously during publication.
        for (const generation of new Set([this.activeGeneration, this.pendingGeneration])) {
          if (generation) bindings.set(generation, attach(generation))
        }
      } catch (error) {
        for (const remove of bindings.values()) void remove()
        throw error
      }
      this.sharedRoutes.set(bindings, attach)
      return () => {
        this.sharedRoutes.delete(bindings)
        return Promise.all([...bindings.values()].map(remove => remove())).then(() => {})
      }
    }, `http.route(${method} ${path})`)
  }

  override registerUpgrade(handle: HttpUpgradeHandler): Disposable<void | Promise<void>> {
    if (typeof handle !== 'function') throw new TypeError('HTTP upgrade handler must be a function')
    const id = Symbol()
    const { refreshUpgrade } = this[adapterAccess]()
    return this.ctx.effect(() => {
      this.sharedUpgrades.set(id, { handle, order: this.nextUpgradeOrder++ })
      try {
        refreshUpgrade()
      } catch (error) {
        this.sharedUpgrades.delete(id)
        throw error
      }
      return () => {
        this.sharedUpgrades.delete(id)
        refreshUpgrade()
      }
    }, 'http.registerUpgrade()')
  }

  override [adapterAccess](): HttpAdapterAccess {
    const service = this
    return {
      ...super[adapterAccess](),
      handle: this.dispatch,
      upgrades: {
        get size() { return service.sharedUpgrades.size + (service.upgradeGeneration?.access.upgrades.size ?? 0) },
        get(id) { return service.sharedUpgrades.get(id)?.handle ?? service.upgradeGeneration?.access.upgrades.get(id) },
        keys() {
          const ranked = new Map(service.upgradeGeneration?.upgradeOrder)
          for (const [id, { order }] of service.sharedUpgrades) ranked.set(id, order)
          return [...ranked].sort(([, left], [, right]) => left - right).map(([id]) => id).values()
        },
      },
    }
  }

  private get upgradeGeneration() { return this.pendingGeneration ?? this.activeGeneration }

  override [startListener](ctx: Context, options: HttpListenerOptions): Promise<() => Promise<void>> {
    return startConfiguredServiceListener(ctx, this, options)
  }
}

export { generationKey }
