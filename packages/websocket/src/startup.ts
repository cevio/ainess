import { waitForFiberActivation, watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { websocketRoutes, type WebSocketRouteDirectoryOptions } from './loader.js'
import type { Websocket } from './service.js'

export async function mountRouteDirectory(
  ctx: Context,
  websocket: Websocket,
  options: WebSocketRouteDirectoryOptions,
): Promise<void> {
  const plugin = websocketRoutes(options)
  let loading: Fiber | undefined
  let cancelled = false
  const stopWatching = watchStartupInterruption(ctx, () => {
    cancelled = true
    return loading?.dispose()
  })
  try {
    // Share this service with the loader before publishing it to listeners.
    const scope = ctx.isolate('websocket')
    loading = scope.plugin((child) => { child.provide('websocket', websocket) })
    await loading.await()
    if (cancelled) return

    loading = scope.plugin(plugin)
    await waitForFiberActivation(ctx, loading)
    if (!cancelled && loading.uid === null) throw new Error('WebSocket route directory was disposed during startup')
  } finally {
    stopWatching()
  }
}
