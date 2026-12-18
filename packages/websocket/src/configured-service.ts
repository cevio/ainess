import { isAbortFromSignal, waitForSignal } from '@ainess/runtime/abort'
import { captureFiberScope, waitForFiberActivation, watchStartupInterruption } from '@ainess/runtime/cordis'
import { Service, type Context, type Disposable, type Fiber } from '@deepseek-ai/cordis'
import type { Ingress } from './listener.js'
import { ownProxy } from './proxy.js'
import { assertRoutePath, namedEndpoint, registerRoute, type TransportRoute } from './route.js'
import { createIngress, listenerState, startListener, Websocket } from './service.js'
import type { WebSocketOptions, WebSocketProxyOptions } from './types.js'

export const nativeWebSocketKey = 'configuredWebSocket'

interface Generation {
  readonly socket: Websocket
}

interface Route {
  readonly attach: (socket: Websocket) => Disposable<Promise<void>>
  readonly registrations: Map<Generation, Disposable<Promise<void>>>
}

function captureEndpoint(endpoint: unknown): unknown {
  if (!endpoint || typeof endpoint !== 'object' || Array.isArray(endpoint)) return endpoint
  const { authorize, onOpen, onMessage, onClose, [namedEndpoint]: named } = endpoint as TransportRoute<unknown>
  return { authorize, onOpen, onMessage, onClose, [namedEndpoint]: named }
}

function register(route: Route, generation: Generation): void {
  const dispose = route.attach(generation.socket)
  route.registrations.set(generation, dispose)
}

export async function waitForOwnedFiber(ctx: Context, fiber: Fiber, signal?: AbortSignal): Promise<boolean> {
  const startup = new AbortController()
  const scope = captureFiberScope(ctx)
  const interrupt = () => {
    startup.abort()
    return fiber.dispose()
  }
  const unwatch = watchStartupInterruption(ctx, interrupt)
  const stopDependency = ctx.on('internal/service', key => {
    if (Object.hasOwn(ctx.fiber.inject, key) && !scope.isCurrent()) return interrupt()
  })
  try {
    const waiting = signal ? AbortSignal.any([startup.signal, signal]) : startup.signal
    await waitForSignal(waitForFiberActivation(ctx, fiber), waiting)
    return fiber.uid !== null
  } catch (error) {
    if (!isAbortFromSignal(error, startup.signal)) throw error
    return false
  } finally {
    unwatch()
    await stopDependency()
  }
}

class ConfiguredWebsocket extends Service {
  [startListener] = Websocket.prototype[startListener]
  address = Websocket.prototype.address
  private readonly state: ReturnType<Websocket[typeof listenerState]> = {}
  private readonly reportError = (error: unknown) => this.ctx.logger.error(error)

  constructor(
    ctx: Context,
    private readonly select: () => Generation | undefined,
    private readonly routes: Set<Route>,
    private readonly generations: Set<Generation>,
  ) {
    super(ctx, 'websocket')
  }

  [listenerState]() { return this.state }

  route(path: string, endpoint: unknown): Disposable<Promise<void>> {
    assertRoutePath(path)
    return this[registerRoute](path, endpoint)
  }

  [registerRoute](path: string, endpoint: unknown): Disposable<Promise<void>> {
    const captured = captureEndpoint(endpoint)
    const attach = (socket: Websocket) => socket[registerRoute](path, captured)
    return this.ctx.effect(() => this.install(attach), `websocket.route(${path})`)
  }

  proxy({ match, resolve }: WebSocketProxyOptions): Disposable<Promise<void>> {
    return ownProxy(this.ctx, () => this.install(socket => socket.proxy({ match, resolve })))
  }

  private install(attach: Route['attach']): Disposable<Promise<void>> {
    const generation = this.select()
    if (!generation) throw new Error('No active WebSocket service')
    const route: Route = { attach, registrations: new Map() }
    register(route, generation)
    this.routes.add(route)
    return async () => {
      this.routes.delete(route)
      await Promise.all([...route.registrations.values()].map(dispose => dispose()))
    }
  }

  [createIngress](timeout?: number | null): Ingress {
    const { select, generations } = this
    const ingresses = new WeakMap<Generation, Ingress>()
    let closing: Promise<void> | undefined
    return {
      handleUpgrade(upgrade) {
        if (closing) return false
        const generation = select()
        if (!generation) return false
        let ingress = ingresses.get(generation)
        if (!ingress) ingresses.set(generation, ingress = generation.socket[createIngress](timeout))
        return ingress.handleUpgrade(upgrade)
      },
      close() {
        return closing ??= Promise.resolve().then(async () => {
          await Promise.all([...generations].map(generation => ingresses.get(generation)?.close()))
        })
      },
    }
  }
}

export function configureWebSocketService(ctx: Context, switchTimeoutMs: number) {
  const scope = ctx.isolate(nativeWebSocketKey)
  const routes = new Set<Route>()
  const generations = new Set<Generation>()
  return {
    scope,
    candidate: {
      name: 'websocket-native',
      async apply(candidate: Context, options: WebSocketOptions) {
        const isolated = candidate.isolate('websocket')
        const loading = isolated.plugin(Websocket, options)
        const timeout = scope.get(nativeWebSocketKey) === undefined ? undefined : AbortSignal.timeout(switchTimeoutMs)
        try {
          if (!await waitForOwnedFiber(candidate, loading, timeout)) return
        } catch (error) {
          if (!isAbortFromSignal(error, timeout)) throw error
          await loading.dispose()
          throw new Error(`WebSocket route update timed out after ${switchTimeoutMs} ms`, { cause: error })
        }
        const socket = isolated.get('websocket')
        if (!socket) throw new Error('Native WebSocket service did not activate')
        const generation: Generation = { socket }
        candidate.effect(() => {
          generations.add(generation)
          return () => {
            generations.delete(generation)
            for (const route of routes) route.registrations.delete(generation)
          }
        }, 'websocket configuration routes')
        candidate.provide(nativeWebSocketKey, generation)
      },
    },
    preparePublish(value: unknown) {
      for (const route of routes) register(route, value as Generation)
    },
    publish() {
      new ConfiguredWebsocket(ctx, () => scope.get(nativeWebSocketKey), routes, generations)
    },
  }
}
