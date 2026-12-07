import { matchesTcpBinding } from '@ainess/runtime'
import { withStartupSignal } from '@ainess/runtime/abort'
import type { Context } from '@deepseek-ai/cordis'
import { createListener } from './listener.js'
import { createIngress, listenerState, type Websocket } from './service.js'
import type { WebSocketListenerOptions } from './types.js'

type Listener = ReturnType<typeof createListener>

export function configureWebSocketListener(ctx: Context, websocket: Websocket) {
  const state = websocket[listenerState]()
  const reportError = (error: unknown) => ctx.logger.error(error)
  let current: { listener: Listener; options: WebSocketListenerOptions } | undefined

  return {
    async update(options: WebSocketListenerOptions, signal: AbortSignal, commit?: () => void) {
      signal.throwIfAborted()
      const previous = current
      if (state.listener !== previous?.listener) throw new Error('The WebSocket service already has a standalone listener')
      const address = previous?.listener.server.address()
      if (previous && address && typeof address !== 'string' && matchesTcpBinding(address, previous.options, options)) {
        previous.listener.setShutdownTimeout(options.shutdownTimeoutMs)
        current = { listener: previous.listener, options }
        commit?.()
        return
      }

      const candidate = createListener(options, websocket[createIngress](null), reportError)
      if (!previous) state.listener = candidate
      try {
        await withStartupSignal(signal, startup => candidate.open(startup))
        signal.throwIfAborted()
      } catch (error) {
        await candidate.close().catch(reportError)
        if (state.listener === candidate) state.listener = undefined
        throw error
      }
      state.listener = candidate
      current = { listener: candidate, options }
      commit?.()
      await previous?.listener.close()
    },
    async close() {
      const listener = current?.listener
      try {
        await listener?.close()
      } finally {
        if (state.listener === listener) state.listener = undefined
      }
    },
  }
}
