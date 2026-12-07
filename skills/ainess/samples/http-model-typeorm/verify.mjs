import assert from 'node:assert/strict'
import { createApp } from './ainess.config.mjs'

const running = await createApp(0).start()
const { http, typeorm } = running.ctx
try {
  const address = http.address()
  assert.ok(address)
  const request = id => fetch(`http://127.0.0.1:${address.port}/api/notes/${id}`, {
    signal: AbortSignal.timeout(5_000),
  })

  const found = await request(1)
  assert.equal(found.status, 200)
  assert.deepEqual(await found.json(), { id: 1, text: 'Ainess' })
  for (const [id, status] of [['bad', 400], [2, 404]]) {
    const response = await request(id)
    assert.equal(response.status, status)
    await response.text()
  }
} finally {
  await running.stop()
}

assert.equal(http.address(), null)
assert.equal(typeorm.isInitialized, false)
console.log('HTTP 200/400/404 and database shutdown verified')
