import type { AddressInfo } from 'node:net'
import { watchStartupInterruption } from '@ainess/runtime/cordis'
import { Service, type Context, type Disposable } from '@deepseek-ai/cordis'
import { WebSocketServer } from 'ws'
import { closePeers, openPeer, refuseUpgrade, type Peer } from './connection.js'
import { createListener, type Ingress } from './listener.js'
import { resolveOptions, type WebSocketTransportOptions } from './options.js'
import { openProxy, ownProxy, selectProxy } from './proxy.js'
import { assertRoutePath, namedEndpoint, registerRoute, type TransportRoute } from './route.js'
import { mountRouteDirectory } from './startup.js'
import type {
  WebSocketAuthorize,
  WebSocketListenerOptions,
  WebSocketOptions,
  WebSocketProxyOptions,
  WebSocketRoute,
  WebSocketRouteOptions,
} from './types.js'

export const createIngress = Symbol.for('@ainess/websocket/create-ingress/v1')
export const startListener = Symbol.for('@ainess/websocket/start-listener/v1')
export const listenerState = Symbol.for('@ainess/websocket/listener-state/v1')

interface Route {
  readonly endpoint: TransportRoute<unknown>
  readonly peers: Set<Peer>
}

export class Websocket extends Service {
  private readonly routeDirectory: WebSocketOptions['routes']
  private readonly options: WebSocketTransportOptions
  private readonly engine: WebSocketServer
  private namedEngine?: WebSocketServer
  private readonly routes = new Map<string, Route>()
  private readonly proxies = new Set<WebSocketProxyOptions & { peers: Set<Peer> }>()
  private readonly peers = new Set<Peer>()
  private readonly state: { stopped: boolean, listener?: ReturnType<typeof createListener> } = { stopped: false }
  private readonly reportError: (error: unknown) => void

  constructor(ctx: Context, options: WebSocketOptions = {}) {
    super(ctx, 'websocket')
    this.routeDirectory = options.routes
    this.options = resolveOptions(options)
    this.reportError = (error) => ctx.logger.error(error)
    this.engine = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      maxPayload: this.options.maxPayload,
      perMessageDeflate: false,
    })
    ctx.effect(() => {
      const interval = this.options.heartbeatIntervalMs
      const heartbeat = interval && setInterval(() => {
        for (const peer of this.peers) peer.heartbeat?.()
      }, interval).unref()
      return async () => {
        this.state.stopped = true
        if (heartbeat) clearInterval(heartbeat)
        await closePeers(this.peers, this.options.closeTimeoutMs)
        await Promise.all([this.engine, this.namedEngine].map(engine => {
          if (engine) return new Promise<void>((resolve) => engine.close(() => resolve()))
        }))
      }
    }, 'websocket.connections')
  }

  async [Service.init](): Promise<void> {
    if (this.routeDirectory !== undefined) await mountRouteDirectory(this.ctx, this, this.routeDirectory)
  }

  route<State>(
    path: string,
    endpoint: WebSocketRouteOptions<State> & { authorize: WebSocketAuthorize<State> },
  ): Disposable<Promise<void>>
  route(path: string, endpoint: WebSocketRoute): Disposable<Promise<void>>
  route(path: string, endpoint: unknown): Disposable<Promise<void>> {
    assertRoutePath(path)
    return this[registerRoute](path, endpoint)
  }

  [registerRoute](path: string, endpoint: unknown): Disposable<Promise<void>> {
    if (!endpoint || typeof endpoint !== 'object' || Array.isArray(endpoint)) {
      throw new TypeError('A WebSocket endpoint must be an object')
    }
    const { authorize, onOpen, onMessage, onClose, [namedEndpoint]: named } = endpoint as TransportRoute<unknown>
    for (const [name, callback] of Object.entries({ authorize, onOpen, onMessage, onClose })) {
      if (callback !== undefined && typeof callback !== 'function') throw new TypeError(`${name} must be a function`)
    }
    const { routes, options } = this
    return this.ctx.effect(() => {
      if (routes.has(path)) throw new Error(`WebSocket route ${path} is already registered`)
      const route: Route = {
        endpoint: { authorize, onOpen, onMessage, onClose, [namedEndpoint]: named },
        peers: new Set(),
      }
      routes.set(path, route)
      return () => {
        routes.delete(path)
        return closePeers(route.peers, options.closeTimeoutMs)
      }
    }, `websocket.route(${path})`)
  }

  proxy(options: WebSocketProxyOptions): Disposable<Promise<void>> {
    const { match, resolve } = options
    if (typeof match !== 'function' || typeof resolve !== 'function') throw new TypeError('Expected proxy callbacks')
    const proxy = { match, resolve, peers: new Set<Peer>() }
    return ownProxy(this.ctx, () => {
      this.proxies.add(proxy)
      return () => {
        this.proxies.delete(proxy)
        return closePeers(proxy.peers, this.options.closeTimeoutMs)
      }
    })
  }

  address(): AddressInfo | null {
    const address = this.state.listener?.server.address()
    return address && typeof address !== 'string' ? address : null
  }

  [listenerState](): { listener?: ReturnType<typeof createListener> } {
    return this.state
  }

  [createIngress](timeoutMs: number | null = this.options.closeTimeoutMs): Ingress {
    const accepted = new Set<Peer>()
    let closing: Promise<void> | undefined
    return {
      handleUpgrade: (upgrade) => {
        const { request } = upgrade
        if (closing || this.state.stopped) return false
        const websocket = request.headers.upgrade?.toLowerCase() === 'websocket'
        const path = request.url?.match(/^(?:https?:\/\/[^/?#]+)?(\/[^?#]*)(?:\?[^#]*)?$/i)?.[1]
        if (!path) return false
        const local = this.routes.get(path)
        let peer: Peer
        let peers: Set<Peer>
        if (local) {
          if (!websocket) return false
          const engine = local.endpoint[namedEndpoint] ? this.getNamedEngine() : this.engine
          peer = openPeer(engine, upgrade, local.endpoint, this.options, this.reportError)
          peers = local.peers
        } else {
          if (!this.proxies.size || request.httpVersion !== '1.1' || !request.url?.startsWith('/')) return false
          if (!websocket && !request.headersDistinct.upgrade?.some(value => value.toLowerCase() === 'websocket')) {
            return false
          }
          const input = { request, pathname: path, requestTarget: request.url }
          let proxy
          try {
            proxy = selectProxy(this.proxies, input)
          } catch {
            refuseUpgrade(upgrade.socket, 500)
            this.reportError(new Error('WebSocket proxy match failed'))
            return true
          }
          if (!proxy) return false
          if (!this.proxies.has(proxy) || closing || this.state.stopped) {
            refuseUpgrade(upgrade.socket, 503)
            return true
          }
          peer = openProxy(upgrade, input, proxy, this.options, this.reportError)
          peers = proxy.peers
        }
        peers.add(peer)
        this.peers.add(peer)
        accepted.add(peer)
        void peer.closed.then(() => {
          peers.delete(peer)
          this.peers.delete(peer)
          accepted.delete(peer)
        })
        return true
      },
      close() {
        return closing ??= closePeers(accepted, timeoutMs)
      },
    }
  }

  private getNamedEngine(): WebSocketServer {
    return this.namedEngine ??= new WebSocketServer({
      noServer: true,
      clientTracking: false,
      perMessageDeflate: false,
      maxPayload: this.options.named.maxPayload,
    })
  }

  async [startListener](ctx: Context, options: WebSocketListenerOptions): Promise<() => Promise<void>> {
    const { state } = this
    if (state.listener) throw new Error('The WebSocket service already has a standalone listener')

    const listener = createListener(options, this[createIngress](null), this.reportError)
    state.listener = listener
    const close = () => listener.close().finally(() => {
      if (state.listener === listener) state.listener = undefined
    })
    const startup = new AbortController()
    const stopWatchingDisposal = watchStartupInterruption(ctx, () => startup.abort())
    const stopWatchingService = ctx.on('internal/service', (name) => {
      if (name === 'websocket' && ctx.get('websocket')?.state !== state) startup.abort()
    })

    try {
      await listener.open(startup.signal)
    } catch (error) {
      await close().catch(this.reportError)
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

export type WebSocketService = Pick<Websocket, 'route' | 'proxy' | 'address'>

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly websocket: Websocket
  }
}

export const websocketListener = {
  name: 'websocket-listener',
  inject: ['websocket'],
  async apply(ctx: Context, options: WebSocketListenerOptions): Promise<void> {
    await ctx.effect(() => ctx.websocket[startListener](ctx, options), 'websocket.listen()')
  },
}
