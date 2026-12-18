import { addAbortListener } from 'node:events'
import type { AddressInfo } from 'node:net'
import { pipeline, Readable } from 'node:stream'
import { Service, type Context, type Disposable, type Fiber } from '@deepseek-ai/cordis'
import { isAbortFromSignal } from '@ainess/runtime/abort'
import findMyWay from 'find-my-way'
import Koa from 'koa'
import { httpControllers, type HttpControllerDirectoryOptions } from './controllers.js'
import { createListener, type HttpHandler, type HttpListenerOptions, type HttpUpgradeHandler } from './listener.js'
import { responseSignals, responseWatches, watchResponseFailure, type ResponseWatch } from './request-signal-storage.js'
import { getHttpRequestSignal } from './request-signal.js'
import {
  composeMiddleware, escapeLiteralHttpPath, findRoute, prepareRouteHandler, registerHttpRoute,
  registerRoute, resolveLiteralHttpPath,
  type HttpRouter, type RouteOptions,
} from './route.js'
import { waitForFiberActivation, watchStartupInterruption } from '@ainess/runtime/cordis'
import {
  adapterAccess, resolveRouteFallback, startListener, type AdapterListener, type HttpAdapterAccess,
} from './adapter-access.js'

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

function canUseRouteFallback(request: Koa.Context): boolean {
  // Koa's initial 404 leaves this flag unset. Assigning ctx.status claims the response.
  const stream = request.req
  return request.status === 404 && request.body === undefined && !Reflect.get(request.response, '_explicitStatus')
    && request.respond !== false && request.writable && !request.headerSent
    && !stream.destroyed && !stream.readableEnded && !stream.readableDidRead && stream.readableFlowing !== true
}

function responseStream(request: Koa.Context): Readable | undefined {
  const { body, status } = request
  if (request.respond === false || !(body instanceof Readable) || request.method === 'HEAD'
    || status === 204 || status === 205 || status === 304) return
  return body
}

function filterResponseErrors(request: Koa.Context, signal: AbortSignal) {
  const { res } = request
  const onError = request.onerror
  let body: Readable | undefined
  let watch: ResponseWatch | undefined
  let responseError: Error | undefined
  let destroyedBy: 'koa' | 'abort' | 'pipeline' | undefined

  function takeSource(source: Readable) {
    body = source
    watch = responseWatches.get(source)
    if (!watch) return
    responseWatches.delete(source)
    // Node may have set closed but not yet emitted the final error. Pipeline only sees .errored then.
    if (!source.closed || !source.errored) watch.stop()
  }

  function watchUnsent(source: Readable) {
    takeSource(source)
    watchResponseFailure(source, error => {
      if (error !== responseError) request.onerror(error)
    })
  }

  function observeInterruption(owner: 'koa' | 'abort') {
    if (body) {
      if (!body.destroyed) destroyedBy = owner
      return true
    }
    // Middleware may still be awaiting work. Koa can only clean up a body with an assigned socket.
    const pending = responseStream(request)
    if (!pending) return false
    watchUnsent(pending)
    if (!res.socket) pending.destroy()
    return true
  }

  // Register before middleware so an abort handler can destroy the source without masking who closed first.
  const subscription = addAbortListener(signal, () => {
    res.off('finish', unwatch)
    if (!res.errored || (!res.socket && request.req.socket.destroyed)) observeInterruption('abort')
  })
  const unwatch = () => subscription[Symbol.dispose]()
  res.once('finish', unwatch)
  request.onerror = function (error: NodeJS.ErrnoException) {
    // Koa forwards the socket error before destroying the body without a cause.
    if (error && error === request.req.socket.errored && observeInterruption('koa')) {
      const brokenPipe = error.code === 'EPIPE' && error.syscall === 'write'
      if (!res.errored && (error.code === 'ECONNRESET' || brokenPipe)) return
      responseError = error
    }
    if (error && body?.errored === error) {
      error = watch?.failure ?? error
      if (isAbortFromSignal(error, responseSignals.get(body))) return
    }
    if (isAbortFromSignal(error, signal)) return
    Reflect.apply(onError, this, [error])
  }

  return () => {
    const source = responseStream(request)
    if (!source) return
    if (res.destroyed) {
      // A controller can return a new stream after the connection closed.
      request.respond = false
      if (source !== body) {
        watchUnsent(source)
        source.destroy()
      }
      return
    }
    if (!request.writable) return

    takeSource(source)
    res.once('close', () => {
      // Only a source still open after cancellation will be destroyed by the pipeline.
      if (destroyedBy === 'abort' && !source.destroyed) destroyedBy = 'pipeline'
    })

    // Keep pipeline diagnostics separate from explicit application calls to onerror.
    request.respond = false
    pipeline(source, res, (error: NodeJS.ErrnoException | null) => {
      const failure = source.errored
      if (destroyedBy === 'koa') {
        // Koa suppresses the body's error event. Its cleanup can fail independently of the socket.
        if (failure && failure !== responseError) request.onerror(failure)
        return
      }
      if (!error || error === responseError) return
      if (error.code === 'ERR_STREAM_PREMATURE_CLOSE') {
        if (responseError && failure !== error) return
        if (source.readableEnded && !failure && signal.aborted) return
        if (destroyedBy === 'abort' && !failure) return
        if (destroyedBy === 'pipeline' && failure === error) return
      }
      request.onerror(error)
    })
  }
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
    adapterListener?: AdapterListener
    onUpgradeChange?: (id: symbol, registered: boolean) => void
  } = { chain: (_request, next) => next() }

  constructor(ctx: Context, options: HttpOptions = {}) {
    super(ctx, 'http')
    this.controllers = options.controllers
    const koa = new Koa(options.koa)
    const router = this.router = findMyWay(options.router)
    koa.use(async (request, next) => {
      const signal = getHttpRequestSignal()
      const watchResponse = signal && filterResponseErrors(request, signal)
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
      const fallback = missed && canUseRouteFallback(request)
        ? resolveRouteFallback(request.req, listener?.onRouteMiss) : undefined
      if (fallback) {
        request.respond = false
        // Reset Koa's default status and let Node choose the final reason phrase.
        request.res.statusCode = 200
        await fallback(request.req, request.res)
      }
      watchResponse?.()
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
      state.chain = composeMiddleware([...registered.values()])
      return () => {
        registered.delete(id)
        state.chain = composeMiddleware([...registered.values()])
      }
    }, 'http.use()')
  }

  route(
    method: HttpMethod,
    path: string,
    ...middleware: [HttpRouteMiddleware, ...HttpRouteMiddleware[]]
  ): Disposable<void | Promise<void>> {
    if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) {
      throw new TypeError('HTTP route paths must start with / and cannot contain ? or #')
    }
    return this[registerRoute](method, path, prepareRouteHandler(method, middleware))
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
    return this[registerRoute](method, escapeLiteralHttpPath(path), prepareRouteHandler(method, middleware), {
      encodedLiteral,
    })
  }

  [registerRoute](
    method: HttpMethod,
    path: string,
    handle: HttpRouteMiddleware,
    options?: RouteOptions,
  ): Disposable<void | Promise<void>> {
    const { router } = this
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
    const address = (this.state.listener ?? this.state.adapterListener)?.address()
    return address && typeof address !== 'string' ? address : null
  }

  registerUpgrade(handle: HttpUpgradeHandler): Disposable<void | Promise<void>> {
    if (typeof handle !== 'function') throw new TypeError('HTTP upgrade handler must be a function')
    const id = Symbol()
    const { state, upgrades } = this
    const refreshUpgrade = () => (state.listener ?? state.adapterListener)?.refreshUpgrade()
    return this.ctx.effect(() => {
      upgrades.set(id, handle)
      try {
        refreshUpgrade()
        state.onUpgradeChange?.(id, true)
      } catch (error) {
        upgrades.delete(id)
        state.onUpgradeChange?.(id, false)
        throw error
      }
      return () => {
        upgrades.delete(id)
        refreshUpgrade()
        state.onUpgradeChange?.(id, false)
      }
    }, 'http.registerUpgrade()')
  }

  /** @internal Used by the optional listening and routing adapter. */
  [adapterAccess](): HttpAdapterAccess {
    const { state } = this
    return {
      identity: state,
      handle: this.handle,
      upgrades: this.upgrades,
      claim(listener) {
        if (state.listener || state.adapterListener) throw new Error('The HTTP service already has a listener')
        state.adapterListener = listener
        return () => { state.adapterListener = undefined }
      },
      refreshUpgrade() { state.adapterListener?.refreshUpgrade() },
      onUpgradeChange(observer) { state.onUpgradeChange = observer },
    }
  }

  async [startListener](ctx: Context, options: HttpListenerOptions): Promise<() => Promise<void>> {
    const { state } = this
    if (state.listener || state.adapterListener) throw new Error('The HTTP service already has a listener')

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
    } catch (error) {
      await close().catch(reportError)
      if (!startup.signal.aborted || error !== startup.signal.reason) throw error
      return close
    } finally {
      stopWatchingDisposal()
      stopWatchingService()
    }
    if (startup.signal.aborted) await close()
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
