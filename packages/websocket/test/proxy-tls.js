import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { websocket, websocketListener } from '@ainess/websocket'
import { Context } from '@deepseek-ai/cordis'
import WebSocket, { WebSocketServer } from 'ws'

// Run in a child so that only this fixture trusts the self-signed localhost certificate.
const server = createServer({
  cert: await readFile(new URL('./fixtures/localhost.pem', import.meta.url)),
  key: await readFile(new URL('./fixtures/localhost-key.pem', import.meta.url)),
})
const wss = new WebSocketServer({ server })
let upgrades = 0
wss.on('connection', peer => {
  upgrades++
  peer.on('message', data => peer.send(data))
})
const app = new Context()
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const { port } = address
  await app.plugin(websocket).await()
  app.websocket.proxy({
    match: () => true,
    resolve: ({ pathname }) => ({
      target: { protocol: 'wss:', hostname: pathname === '/valid' ? 'localhost' : '127.0.0.1', port },
    }),
  })
  await app.plugin(websocketListener, { port: 0, host: '127.0.0.1' }).await()
  const origin = `ws://127.0.0.1:${app.websocket.address()?.port}`
  const client = new WebSocket(origin + '/valid')
  if (process.argv.includes('--untrusted')) {
    await assert.rejects(once(client, 'open'), /502/)
    assert.equal(upgrades, 0)
  } else {
    await once(client, 'open')
    const reply = once(client, 'message')
    client.send('verified')
    assert.equal(String((await reply)[0]), 'verified')
    client.close()
    await once(client, 'close')
    const mismatch = new WebSocket(origin + '/wrong-host')
    await assert.rejects(once(mismatch, 'open'), /502/)
    assert.equal(upgrades, 1)
  }
} finally {
  await app.fiber.dispose()
  wss.close()
  await new Promise(resolve => server.close(resolve))
}
