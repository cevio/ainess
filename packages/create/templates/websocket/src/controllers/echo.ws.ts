import type { WebSocketRouteModule } from '@ainess/websocket/loader'

const echo: WebSocketRouteModule = () => ({
  onMessage: (connection, message) => connection.send(message),
})

export default echo
