import assert from 'node:assert/strict'
import test from 'node:test'
import { http, httpListener } from '@ainess/http'
import { httpNext } from '@ainess/http-next'
import { Context } from '@deepseek-ai/cordis'
import { dir, dev, submitServerAction } from './fixtures/next.js'

test('Next uses the configured public origin behind a reverse proxy', { timeout: 60_000 }, async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const origin = 'https://pages.example.test:8443'
  const prepareNext = httpNext({ dir, dev, apiPrefix: '/-', publicOrigin: origin })
  await app.plugin(httpListener, {
    host: '127.0.0.1',
    port: 0,
    prepare: (server, handle, signal) => prepareNext(server, handle, signal),
  }).await()
  const address = app.http.address()
  assert.ok(address)
  const backend = `http://127.0.0.1:${address.port}`

  const redirect = await fetch(`${backend}/api/request-origin`, { redirect: 'manual' })
  assert.equal(redirect.status, 307)
  assert.deepEqual(await redirect.json(), { origin })
  assert.equal(redirect.headers.get('location'), origin + '/probe.txt')

  const page = await fetch(backend)
  assert.equal(page.status, 200)
  await submitServerAction(backend, await page.text(), origin)
})
