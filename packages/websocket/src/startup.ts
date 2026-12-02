import type { Context, Fiber, FiberState } from '@deepseek-ai/cordis'
import { websocketRoutes, type WebSocketRouteDirectoryOptions } from './loader.js'
import type { Websocket } from './service.js'

// Cordis 4.1 exports FiberState as a const enum in its declarations only.
const active: FiberState.ACTIVE = 2
const loadingState: FiberState.LOADING = 1

async function waitForRoutes(ctx: Context, fiber: Fiber): Promise<void> {
  let unsubscribe: ReturnType<Context['on']> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const observe = () => {
        void fiber.await().then(() => {
          if (fiber.uid === null || fiber.state === active) resolve()
        }, reject)
      }
      unsubscribe = ctx.on('internal/status', (changed) => {
        if (changed === fiber) observe()
      })
      observe()
    })
  } finally {
    await unsubscribe?.()
  }
}

export async function mountRouteDirectory(
  ctx: Context,
  websocket: Websocket,
  options: WebSocketRouteDirectoryOptions,
): Promise<void> {
  const plugin = websocketRoutes(options)
  const owners = new Set<Fiber>()
  for (let fiber = ctx.fiber; !owners.has(fiber); fiber = fiber.parent.fiber) owners.add(fiber)

  let loading: Fiber | undefined
  let cancelled = false
  const cancel = () => {
    cancelled = true
    return loading?.dispose()
  }
  const stopDisposal = ctx.on('internal/plugin', (fiber) => {
    if (fiber.uid === null && owners.has(fiber)) return cancel()
  })
  const stopUpdates = [...owners].filter(fiber => fiber.state === loadingState).map(fiber =>
    fiber.ctx.on('internal/update', (_config, next) => {
      // Cordis can defer the unloading status until the superseded startup finishes.
      const epoch = fiber['_runner'].epoch
      const updating = next()
      if (fiber['_runner'].epoch === epoch) return updating
      return Promise.all([updating, cancel()]).then(() => {})
    }),
  )
  try {
    // Share this service with the loader before publishing it to listeners.
    const scope = ctx.isolate('websocket')
    loading = scope.plugin((child) => { child.provide('websocket', websocket) })
    await loading.await()
    if (cancelled) return

    loading = scope.plugin(plugin)
    // Match the underlying Fiber identity carried by lifecycle events.
    await waitForRoutes(ctx, loading.ctx.fiber)
    if (!cancelled && loading.uid === null) throw new Error('WebSocket route directory was disposed during startup')
  } finally {
    stopDisposal()
    for (const stop of stopUpdates) stop()
  }
}
