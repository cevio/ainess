import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { httpFromConfig, httpListenerFromConfig } from '@ainess/http/config-center'
import { websocketFromConfig } from '@ainess/websocket/config-center'
import { websocketHttp } from '@ainess/websocket/http'

export default defineApp({
  services: false,
  plugins: [
    use(configCenter({ address: { host: '127.0.0.1', port: 9910 } })),
    use(httpFromConfig({ namespace: 'gateway', paths: [['http']] }), {
      controllers: { directory: new URL('./controllers/', import.meta.url) },
    }),
    use(websocketFromConfig({ namespace: 'gateway', paths: [['websocket']] }), {
      routes: { directory: new URL('./ws/', import.meta.url) },
    }),
    use(websocketHttp),
  ],
  entries: [
    use(httpListenerFromConfig({ namespace: 'gateway', paths: [['listener']] }), { shutdownTimeoutMs: 1_000 }),
  ],
})
