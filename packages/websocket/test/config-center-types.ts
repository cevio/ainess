import { websocketFromConfig, websocketListenerFromConfig } from '@ainess/websocket/config-center'
import type { Context } from '@deepseek-ai/cordis'

export function mount(ctx: Context) {
  const service = websocketFromConfig({ namespace: 'websocket', paths: [['plugin']] })
  ctx.plugin(service)
  ctx.plugin(service, { routes: { prefix: '/ws' }, named: { maxConcurrentCalls: 8 } })
  const listener = websocketListenerFromConfig({ namespace: 'websocket', paths: [['listener']] })
  ctx.plugin(listener)
  ctx.plugin(listener, { shutdownTimeoutMs: 100 })
  // @ts-expect-error Local listener ports are numeric.
  ctx.plugin(listener, { port: '3000' })
  return ctx.websocket.address()
}
