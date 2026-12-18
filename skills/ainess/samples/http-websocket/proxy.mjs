import assert from 'node:assert/strict'
import { once } from 'node:events'
import { websocket, websocketListener } from '@ainess/websocket'
import { Context } from '@deepseek-ai/cordis'

const host = '127.0.0.1'
const upstream = new Context()
const gateway = new Context()
const listeners = []
const path = '/a/x%2Fy?k=1&k=2&v=&q=a+b'
let lookups = 0

try {
  await upstream.plugin(websocket).await()
  upstream.websocket.route('/a/x%2Fy', {
    authorize({ request }) {
      assert.equal(request.url, path)
      return { accept: true, state: undefined }
    },
    onMessage: (peer, message) => peer.send(message),
  })
  const server = await upstream.plugin(websocketListener, { host, port: 0 }).await()
  listeners.push(server)
  const target = { protocol: 'ws:', hostname: host, port: upstream.websocket.address().port }

  await gateway.plugin(websocket).await()
  await gateway.plugin({
    inject: ['websocket'],
    apply(ctx) {
      ctx.websocket.proxy({
        match: ({ pathname }) => pathname.startsWith('/relay/'),
        async resolve({ pathname, requestTarget, signal }) {
          signal.throwIfAborted()
          lookups++
          if (!pathname.startsWith('/relay/a/')) return { status: 404 }
          return { target, requestTarget: requestTarget.slice('/relay'.length) }
        },
      })
    },
  }).await()
  listeners.push(await gateway.plugin(websocketListener, { host, port: 0 }).await())
  const addresses = [gateway.websocket.address()]
  if (process.argv.includes('--shared')) {
    const { http, httpListener } = await import('@ainess/http')
    const { websocketHttp } = await import('@ainess/websocket/http')
    await gateway.plugin(http).await()
    await gateway.plugin(websocketHttp).await()
    listeners.push(await gateway.plugin(httpListener, { host, port: 0 }).await())
    addresses.push(gateway.http.address())
  }

  for (const { port } of addresses) {
    const signal = AbortSignal.timeout(5_000)
    const client = new WebSocket(`ws://${host}:${port}/relay${path}`)
    await once(client, 'open', { signal })
    for (const message of ['hello', 'again']) {
      const reply = once(client, 'message', { signal })
      client.send(message)
      assert.equal((await reply)[0].data, message)
    }
    const closed = once(client, 'close', { signal })
    client.close(4001, 'done')
    const [event] = await closed
    assert.equal(event.code, 4001)
    assert.equal(event.reason, 'done')
  }
  assert.equal(lookups, addresses.length)
  console.log(`WebSocket proxy passed on ${addresses.length} listener(s)`)
} finally {
  for (const listener of listeners.reverse()) await listener.dispose()
  await gateway.fiber.dispose()
  await upstream.fiber.dispose()
}
