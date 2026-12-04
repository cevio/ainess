import type { AddressInfo } from 'node:net'
import { Service, type Context, type Disposable, type Fiber } from '@deepseek-ai/cordis'
import findMyWay from 'find-my-way'
import Koa from 'koa'
import compose from 'koa-compose'
import { httpControllers, type HttpControllerDirectoryOptions } from './controllers.js'
import { createListener, type HttpHandler, type HttpListenerOptions, type HttpUpgradeHandler } from './listener.js'
import {
  escapeLiteralHttpPath, findRoute, registerHttpRoute, registerRoute, resolveLiteralHttpPath,
  type HttpRouter, type RouteOptions,
} from './route.js'
import { waitForFiberActivation, watchStartupInterruption } from '@ainess/runtime/cordis'

export { defineController, type HttpControllerInput, type HttpControllerOptions } from './controller.js'
export type {
  HttpHandler,
  HttpListenerOptions,
  HttpPrepare,
  HttpUpgrade,
  HttpUpgradeHandler,
  PreparedHttp,
} from './listener.js'

export type HttpMethod = findMyWay.HTTPMethod
export type HttpRouteMiddleware = Koa.Middleware<Koa.DefaultState, { params: Record<string, string | undefined> }>

export interface HttpOptions {
  koa?: ConstructorParameters<typeof Koa>[0]
  router?: Pick<findMyWay.Config<findMyWay.HTTPVersion.V1>,
    'caseSensitive' | 'ignoreTrailingSlash' | 'ignoreDuplicateSlashes' | 'maxParamLength'>
  controllers?: HttpControllerDirectoryOptions
}

const startListener = Symbol.for('@ainess/http/start-listener/v1')

function canUseRouteFallback(request: Koa.Context): boolean {
  // Koa's initial 404 leaves this flag unset. Assigning ctx.status claims the response.
  const stream = request.req
  return request.status === 404 && request.body === undefined && !Reflect.get(request.response, '_explicitStatus')
    && request.respond !== false && request.writable && !request.headerSent
    && !stream.destroyed && !stream.readableEnded && !stream.readableDidRead && stream.readableFlowing !== true
}

class Http extends Service {
  private readonly controllers: HttpControllerDirectoryOptions | undefined
  private readonly handle: HttpHandler
  private readonly middleware = new Map<symbol, Koa.Middleware>()
  private readonly upgrades = new Map<symbol, HttpUpgradeHandler>()
  private literalAliases = 0
  private readonly router: HttpRouter
  private readonly state: {
    chain: Koa.Middleware
    listener?: ReturnType<typeof createListener>
  } = { chain: compose([]) }

  constructor(ctx: Context, options: HttpOptions = {}) {
    super(ctx, 'http')
    this.controllers = options.controllers
    const koa = new Koa(options.koa)
    const router = this.router = findMyWay(options.router)
    koa.use(async (request, next) => {
      const listener = this.state.listener
      let missed = false
      await this.state.chain(request, async () => {
        const method = request.method as HttpMethod
        const path = this.literalAliases ? resolveLiteralHttpPath(router, method, request.path) : request.path
        const route = findRoute(router, method, path) ?? (method === 'HEAD' ? findRoute(router, 'GET', path) : null)
        if (route) return route.store.handle(Object.assign(request, { params: route.params }), next)
        missed = true
        return next()
      })
      const fallback = missed && canUseRouteFallback(request) ? listener?.onRouteMiss : undefined
      if (fallback) {
        request.respond = false
        // Reset Koa's default status and let Node choose the final reason phrase.
        request.res.statusCode = 200
        await fallback(request.req, request.res)
      }
    })
    this.handle = koa.callback()
  }

  async [Service.init](): Promise<void> {
    if (this.controllers === undefined) return
    const plugin = httpControllers(this.controllers)
    const ctx = this.ctx

    let loading: Fiber | undefined
    let cancelled = false
    const unwatch = watchStartupInterruption(ctx, () => {
      cancelled = true
      return loading?.dispose()
    })
    try {
      // Let the loader consume this router while the public HTTP service is still starting.
      const scope = ctx.isolate('http')
      loading = scope.plugin((child) => { child.provide('http', this) })
      await loading.await()
      if (cancelled) return

      loading = scope.plugin(plugin)
      await waitForFiberActivation(ctx, loading)
      if (!cancelled && loading.uid === null) throw new Error('HTTP controller directory was disposed during startup')
    } finally {
      unwatch()
    }
  }

  use(middleware: Koa.Middleware): void {
    if (typeof middleware !== 'function') throw new TypeError('HTTP middleware must be a function')
    const id = Symbol()
    const { middleware: registered, state } = this
    this.ctx.effect(() => {
      registered.set(id, middleware)
      state.chain = compose([...registered.values()])
      return () => {
        registered.delete(id)
        state.chain = compose([...registered.values()])
      }
    }, 'http.use()')
  }

  route(
    method: HttpMethod,
    path: string,
    ...middleware: [HttpRouteMiddleware, ...HttpRouteMiddleware[]]
  ): Disposable<void | Promise<void>> {
    return this[registerRoute](method, path, middleware)
  }

  routeLiteral(
    method: HttpMethod,
    path: string,
    ...middleware: [HttpRouteMiddleware, ...HttpRouteMiddleware[]]
  ): Disposable<void | Promise<void>> {
    if (typeof path !== 'string' || !path.startsWith('/') || /[*?#\\\u0000-\u001f]/.test(path)) {
      throw new TypeError('Invalid literal HTTP route path')
    }
    const encodedLiteral = encodeURI(path) !== path.split('/').map(encodeURIComponent).join('/')
    return this[registerRoute](method, escapeLiteralHttpPath(path), middleware, { encodedLiteral })
  }

  [registerRoute](
    method: HttpMethod,
    path: string,
    middleware: HttpRouteMiddleware[],
    options?: RouteOptions,
  ): Disposable<void | Promise<void>> {
    if (typeof method !== 'string') throw new TypeError('An HTTP route must use one method')
    if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) {
      throw new TypeError('HTTP route paths must start with / and cannot contain ? or #')
    }
    if (!middleware.length) throw new TypeError('An HTTP route requires at least one middleware')
    const { router } = this
    const handle = compose(middleware)
    const register = () => registerHttpRoute(router, method, path, handle, options)
    return this.ctx.effect(() => {
      const remove = register()
      if (!options?.encodedLiteral) return remove
      this.literalAliases++
      return () => {
        this.literalAliases--
        remove()
      }
    }, `http.route(${method} ${path})`)
  }

  address(): AddressInfo | null {
    const address = this.state.listener?.address()
    return address && typeof address !== 'string' ? address : null
  }

  registerUpgrade(handle: HttpUpgradeHandler): Disposable<void | Promise<void>> {
    if (typeof handle !== 'function') throw new TypeError('HTTP upgrade handler must be a function')
    const id = Symbol()
    const { state, upgrades } = this
    return this.ctx.effect(() => {
      upgrades.set(id, handle)
      try {
        state.listener?.refreshUpgrade()
      } catch (error) {
        upgrades.delete(id)
        throw error
      }
      return () => {
        upgrades.delete(id)
        state.listener?.refreshUpgrade()
      }
    }, 'http.registerUpgrade()')
  }

  async [startListener](ctx: Context, options: HttpListenerOptions): Promise<() => Promise<void>> {
    const { state } = this
    if (state.listener) throw new Error('The HTTP service already has a listener')

    const reportError = (error: unknown) => ctx.logger.error(error)
    const listener = createListener(options, reportError, this.upgrades)
    state.listener = listener
    const close = () => listener.close().finally(() => {
      if (state.listener === listener) state.listener = undefined
    })
    const startup = new AbortController()
    const stopWatchingDisposal = watchStartupInterruption(ctx, () => startup.abort())
    const stopWatchingService = ctx.on('internal/service', (name) => {
      if (name === 'http' && ctx.get('http')?.state !== state) startup.abort()
    })

    try {
      await listener.open(this.handle, startup.signal)
      if (startup.signal.aborted) await close()
    } catch (error) {
      await close().catch(reportError)
      if (!startup.signal.aborted) throw error
    } finally {
      stopWatchingDisposal()
      stopWatchingService()
    }
    return close
  }
}

export { Http as http }
export type HttpService = Pick<Http, 'use' | 'route' | 'routeLiteral' | 'address' | 'registerUpgrade'>

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly http: Http
  }
}

export const httpListener = {
  name: 'http-listener',
  inject: ['http'],
  async apply(ctx: Context, options: HttpListenerOptions): Promise<void> {
    await ctx.effect(() => ctx.http[startListener](ctx, options), 'http.listen()')
  },
}
