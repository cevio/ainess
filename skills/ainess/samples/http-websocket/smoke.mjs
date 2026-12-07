import assert from 'node:assert/strict'
import { once } from 'node:events'

const { default: app } = process.argv.includes('--config-center')
  ? await import('./ainess.config-center.mjs')
  : await import('./ainess.config.mjs')
const running = await app.start({ signal: AbortSignal.timeout(10_000) })
let client

try {
  const address = running.ctx.http.address()
  assert.ok(address)
  const signal = AbortSignal.timeout(5_000)
  const http = await fetch(`http://${address.address}:${address.port}/api/health`, { signal })
  assert.equal(http.status, 200)
  assert.deepEqual(await http.json(), { ok: true })

  client = new WebSocket(`ws://${address.address}:${address.port}/ws/echo`)
  await once(client, 'open', { signal })
  const reply = once(client, 'message', { signal })
  client.send('hello')
  assert.equal((await reply)[0].data, 'hello')
} finally {
  client?.close()
  await running.stop()
}

console.log('HTTP and WebSocket round trips passed on one listener')
