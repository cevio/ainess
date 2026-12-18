import assert from 'node:assert/strict'
import { once } from 'node:events'
import { get, IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import test from 'node:test'
import { http, httpListener } from '@ainess/http'
import { loadHttpControllers } from '@ainess/http/controllers'
import { httpNext } from '@ainess/http-next'
import { websocket, websocketListener } from '@ainess/websocket'
import { websocketHttp } from '@ainess/websocket/http'
import { Context } from '@deepseek-ai/cordis'
import { dir, dev, submitServerAction } from './fixtures/next.js'

const directory = new URL('./fixtures/controllers/', import.meta.url)

test('Next and Ainess serve API, RSC, a Server Action, and assets on one port', { timeout: 90_000 }, async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  await app.plugin(websocket).await()
  await app.plugin(websocketHttp).await()
  await app.plugin({
    inject: ['http', 'websocket'],
    apply(ctx) {
      ctx.http.use(async (request, next) => {
        request.set('x-ainess', 'koa')
        await next()
      })
      ctx.websocket.route('/api/echo', {
        onMessage: (connection, message) => connection.send(message),
      })
      return loadHttpControllers(ctx, { directory, prefix: '/-' })
    },
  }).await()
  if (dev) {
    const upstream = new Context()
    t.after(() => upstream.fiber.dispose())
    await upstream.plugin(websocket).await()
    upstream.websocket.route('/echo', {
      onMessage: (connection, message) => connection.send(message),
    })
    await upstream.plugin(websocketListener, { host: '127.0.0.1', port: 0 }).await()
    const address = upstream.websocket.address()
    assert.ok(address)
    app.websocket.proxy({
      match: ({ pathname }) => pathname === '/relay',
      resolve: () => ({
        target: { protocol: 'ws:', hostname: '127.0.0.1', port: address.port },
        requestTarget: '/echo',
      }),
    })
    const previous = process.env.AINESS_TEST_NEXT_WEBSOCKET_UPSTREAM
    process.env.AINESS_TEST_NEXT_WEBSOCKET_UPSTREAM = `http://127.0.0.1:${address.port}`
    t.after(() => {
      if (previous === undefined) delete process.env.AINESS_TEST_NEXT_WEBSOCKET_UPSTREAM
      else process.env.AINESS_TEST_NEXT_WEBSOCKET_UPSTREAM = previous
    })
  }
  const shouldForwardUpgrade = t.mock.fn((/** @type {IncomingMessage} */ request) => request.url === '/proxy-echo')
  /** @type {import('@ainess/http').PreparedHttp | undefined} */
  let prepared
  const prepareNext = httpNext({ dir, dev, apiPrefix: '/-', shouldForwardUpgrade })
  /** @type {import('@ainess/http').HttpPrepare} */
  const prepare = async (...args) => prepared = await prepareNext(...args)
  const options = { host: '127.0.0.1', port: 0, prepare }
  const listener = await app.plugin(httpListener, options).await()
  const address = app.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`

  const health = await fetch(`${origin}/-/health`)
  assert.equal(health.headers.get('x-ainess'), 'koa')
  assert.deepEqual(await health.json(), { ok: true })
  const missing = await fetch(`${origin}/-/missing`)
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('x-ainess'), 'koa')
  await missing.text()
  const similarPrefix = await fetch(`${origin}/-extra`)
  assert.equal(similarPrefix.status, 404)
  assert.equal(similarPrefix.headers.get('x-ainess'), null)
  await similarPrefix.text()

  for (const [path, owner] of [['/-/health', 'koa'], ['/web/../-/health', undefined]]) {
    const actual = await new Promise((resolve, reject) => {
      const request = get(origin, { path: `${origin}${path}`, signal: AbortSignal.timeout(5_000) }, (response) => {
        response.resume()
        resolve(response.headers['x-ainess'])
      })
      request.once('error', reject)
    })
    assert.equal(actual, owner)
  }

  const page = await fetch(origin)
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('x-ainess'), null)
  const html = await page.text()
  assert.match(html, /Next server component/)
  assert.match(html, /data-request-signal="active"/)
  assert.match(html, /Client count/)
  const asset = html.match(/src="([^\"]*\/_next\/static\/[^\"]+\.js[^\"]*)"/)?.[1]
  assert.ok(asset)
  const script = await fetch(new URL(asset, origin))
  assert.equal(script.status, 200)
  assert.ok((await script.text()).length > 0)
  assert.equal(await (await fetch(`${origin}/probe.txt`)).text(), 'Next public file\n')

  const flight = await fetch(origin, { headers: { rsc: '1' } })
  assert.match(flight.headers.get('content-type') ?? '', /^text\/x-component/)
  assert.match(await flight.text(), /Next server component/)

  const reply = await fetch(`${origin}/api/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'original request body' }),
  })
  assert.equal(reply.status, 200)
  assert.equal(reply.headers.get('set-cookie'), 'echo=ok; Path=/; HttpOnly')
  assert.deepEqual(await reply.json(), { value: 'original request body' })

  await submitServerAction(origin, html)

  // Next has installed its native listener after the page request. An
  // in-memory connection checks the adapter's ownership result directly.
  const unowned = new Socket()
  const request = new IncomingMessage(unowned)
  request.url = '/unowned-websocket'
  request.headers.upgrade = 'websocket'
  try {
    assert.equal(prepared?.onUpgrade?.({
      request, socket: unowned, head: Buffer.alloc(0), signal: new AbortController().signal,
    }), false)
  } finally {
    unowned.destroy()
  }

  const client = new AbortController()
  const signalEndpoint = `${origin}/api/request-signal`
  try {
    const streaming = await fetch(signalEndpoint, { signal: client.signal })
    assert.equal(streaming.status, 200)
  } finally {
    client.abort()
  }
  const disconnected = await fetch(`${signalEndpoint}?disconnected`, { signal: AbortSignal.timeout(5_000) })
  assert.equal(disconnected.status, 204)

  const wsOrigin = origin.replace('http:', 'ws:')
  const hmr = dev ? new WebSocket(`${wsOrigin}/_next/hmr?id=ainess-http-next-test`) : undefined
  if (hmr) {
    t.after(() => hmr.close())
    await once(hmr, 'open', { signal: AbortSignal.timeout(10_000) })
  }
  const beforeBusinessUpgrade = shouldForwardUpgrade.mock.callCount()
  const socket = new WebSocket(`${wsOrigin}/api/echo`)
  t.after(() => socket.close())
  await once(socket, 'open', { signal: AbortSignal.timeout(10_000) })
  const message = once(socket, 'message', { signal: AbortSignal.timeout(10_000) })
  socket.send('WebSocket echo on a Next route')
  assert.equal((await message)[0].data, 'WebSocket echo on a Next route')
  assert.equal(shouldForwardUpgrade.mock.callCount(), beforeBusinessUpgrade)
  if (dev) {
    const relay = new WebSocket(`${wsOrigin}/relay`)
    t.after(() => relay.close())
    await once(relay, 'open', { signal: AbortSignal.timeout(10_000) })
    const forwarded = once(relay, 'message', { signal: AbortSignal.timeout(10_000) })
    relay.send('transparent')
    assert.equal((await forwarded)[0].data, 'transparent')
    assert.equal(shouldForwardUpgrade.mock.callCount(), beforeBusinessUpgrade)
    relay.close()
    const proxy = new WebSocket(`${wsOrigin}/proxy-echo`)
    t.after(() => proxy.close())
    await once(proxy, 'open', { signal: AbortSignal.timeout(10_000) })
    const echoed = once(proxy, 'message', { signal: AbortSignal.timeout(10_000) })
    proxy.send('WebSocket echo via an explicit Next rewrite')
    assert.equal((await echoed)[0].data, 'WebSocket echo via an explicit Next rewrite')
    proxy.close()
  }
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(10_000) })
  const hmrClosed = hmr && once(hmr, 'close', { signal: AbortSignal.timeout(10_000) })
  const [, [event]] = await Promise.all([listener.dispose(), closed, hmrClosed])
  assert.equal(event.code, 1001)
  assert.equal(app.http.address(), null)
  await assert.rejects(fetch(origin), TypeError)
})
