import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { websocket } from '@ainess/websocket'
import { websocketHttp } from '@ainess/websocket/http'

export default defineApp({
  services: false,
  plugins: [
    use(http, { controllers: { directory: new URL('./controllers/', import.meta.url), prefix: '/api' } }),
    use(websocket, { routes: { directory: new URL('./ws/', import.meta.url), prefix: '/ws' } }),
    use(websocketHttp),
  ],
  entries: [use(httpListener, { host: '127.0.0.1', port: 3100, shutdownTimeoutMs: 1_000 })],
})
