import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { http, httpListener } from '@ainess/http'
import { Context } from '@deepseek-ai/cordis'

const host = '127.0.0.1'

/** @param {import('@ainess/http').HttpService} service */
function origin(service) {
  const address = service.address()
  assert.ok(address)
  return `http://${host}:${address.port}`
}

test('Cordis consumers register Koa middleware and routes with params and static priority', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())

  const routes = app.plugin({
    inject: ['http'],
    apply(ctx) {
      ctx.http.use(async (request, next) => {
        request.set('x-registered', 'yes')
        await next()
      })
      ctx.http.route('GET', '/users/:id', async (request, next) => {
        request.set('x-route', 'users')
        await next()
      }, (request) => {
        request.body = { id: request.params.id }
      })
      ctx.http.route('GET', '/users/current', (request) => {
        request.body = 'current user'
      })
      ctx.http.route('GET', '/files/*', (request) => {
        request.body = request.params['*']
      })
    },
  })
  await app.plugin(http).await()
  await routes.await()
  assert.equal(app.http.address(), null)
  await app.plugin(httpListener, { host, port: 0 }).await()
  const url = origin(app.http)

  const user = await fetch(`${url}/users/42?sort=name`)
  assert.equal(user.status, 200)
  assert.equal(user.headers.get('x-registered'), 'yes')
  assert.equal(user.headers.get('x-route'), 'users')
  assert.deepEqual(await user.json(), { id: '42' })
  assert.equal(await (await fetch(`${url}/users/current`)).text(), 'current user')
  assert.equal(await (await fetch(`${url}/files/docs/readme.md`)).text(), 'docs/readme.md')
  const head = await fetch(`${url}/users/42`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')

  await routes.dispose()
  const missing = await fetch(`${url}/users/42`)
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('x-registered'), null)
  await missing.text()
})

test('middleware already selected by an in-flight request survives its owner retiring', async t => {
  const app = new Context()
  const events = new EventEmitter()
  const entered = once(events, 'entered', { signal: t.signal })
  const release = once(events, 'release')
  t.after(() => {
    events.emit('release')
    return app.fiber.dispose()
  })
  await app.plugin(http).await()
  app.http.use(async (_request, next) => {
    events.emit('entered')
    await release
    await next()
    await assert.rejects(next(), /next\(\) called multiple times/)
  })
  const middleware = await app.plugin({
    inject: ['http'],
    apply(ctx) {
      ctx.http.use((request, next) => {
        request.set('x-middleware', 'selected')
        return next()
      })
    },
  }).await()
  app.http.route('GET', '/', request => { request.body = 'ready' })
  await app.plugin(httpListener, { host, port: 0 }).await()
  const url = origin(app.http)
  const inFlight = fetch(url)
  await entered
  await middleware.dispose()
  events.emit('release')
  const first = await inFlight
  assert.equal(first.headers.get('x-middleware'), 'selected')
  assert.equal(await first.text(), 'ready')
  const second = await fetch(url)
  assert.equal(second.headers.get('x-middleware'), null)
  assert.equal(await second.text(), 'ready')
})

test('literal HTTP routes match encoded paths and release their aliases with the owner', async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  await app.plugin(httpListener, { host, port: 0 }).await()
  /** @type {import('@ainess/http').HttpService} */
  const service = app.http
  const route = service.routeLiteral('GET', '/manual/guide:read+copy.txt', request => {
    request.set('X-Request-Path', request.path)
    request.body = 'guide'
  })
  const path = '/manual/' + encodeURIComponent('guide:read+copy.txt')
  const url = origin(service) + path
  const get = await fetch(url)
  assert.equal(await get.text(), 'guide')
  assert.equal(get.headers.get('x-request-path'), path)
  assert.equal((await fetch(url, { method: 'HEAD' })).status, 200)
  await route()
  const missing = await fetch(url)
  assert.equal(missing.status, 404)
  await missing.text()
})

test('encoded literal routes use the router path normalization rules', async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http, {
    router: { caseSensitive: false, ignoreTrailingSlash: true, ignoreDuplicateSlashes: true },
  }).await()
  const remove = app.http.routeLiteral('GET', '/Files/Week:1.txt', request => {
    request.set('X-Route', 'literal')
    request.set('X-Request-Path', request.path)
    request.body = 'guide'
  })
  app.http.route('GET', '/Files/*', request => {
    request.set('X-Route', 'wildcard')
    request.body = 'fallback'
  })
  await app.plugin(httpListener, { host, port: 0 }).await()
  const url = origin(app.http)
  const paths = [
    '/files/week:1.txt', '/files/week%3A1.txt',
    '/Files/Week:1.txt/', '/Files/Week%3A1.txt/',
    '/Files//Week:1.txt', '/Files//Week%3A1.txt',
  ]
  for (const method of ['GET', 'HEAD']) {
    for (const path of paths) {
      const response = await fetch(url + path, { method })
      assert.equal(response.headers.get('x-route'), 'literal', `${method} ${path}`)
      assert.equal(response.headers.get('x-request-path'), path)
      await response.text()
    }
  }
  await remove()
  const fallback = await fetch(url + paths[1])
  assert.equal(fallback.headers.get('x-route'), 'wildcard')
  await fallback.text()
})

test('conflicting routes roll back registrations from the failed consumer', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  app.http.route('GET', '/users/:id', (request) => {
    request.body = request.params.id
  })
  const conflicting = app.plugin({
    inject: ['http'],
    apply(ctx) {
      ctx.http.route('GET', '/extra', (request) => { request.body = 'extra' })
      ctx.http.route('GET', '/users/:name', (request) => { request.body = request.params.name })
    },
  })
  await assert.rejects(conflicting.await(), /already declared/i)

  await app.plugin(httpListener, { host, port: 0 }).await()
  const url = origin(app.http)
  assert.equal(await (await fetch(`${url}/users/42`)).text(), '42')
  const extra = await fetch(`${url}/extra`)
  assert.equal(extra.status, 404)
  await extra.text()
})

test('a port conflict cleans up the prepared handler and allows another listener', async (t) => {
  const occupied = createServer().listen(0, host)
  await once(occupied, 'listening')
  const address = occupied.address()
  assert.ok(address && typeof address !== 'string')
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await new Promise((resolve) => occupied.close(resolve))
  })
  await app.plugin(http).await()
  const cleaned = t.mock.fn()
  const failed = app.plugin(httpListener, {
    host,
    port: address.port,
    prepare(server, handleHttp) {
      assert.equal(server.listening, false)
      return { handle: handleHttp, dispose: cleaned }
    },
  })
  await assert.rejects(failed.await(), { code: 'EADDRINUSE' })
  assert.equal(cleaned.mock.callCount(), 1)
  assert.equal(app.http.address(), null)

  const listener = await app.plugin(httpListener, { host, port: 0 }).await()
  const url = origin(app.http)
  await assert.rejects(app.plugin(httpListener, { host, port: 0 }).await(), /already has a listener/i)
  await listener.dispose()
  assert.equal(app.http.address(), null)
  await assert.rejects(fetch(url), TypeError)
})

test('disposing a listener during preparation releases the handler without opening the port', {
  timeout: 5_000,
}, async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const events = new EventEmitter()
  const preparing = once(events, 'preparing')
  const open = t.mock.fn()
  const cleaned = t.mock.fn()
  const listener = app.plugin(httpListener, {
    host,
    port: 0,
    async prepare(server, handleHttp) {
      const ready = once(events, 'ready')
      server.on('listening', open)
      events.emit('preparing')
      await ready
      return { handle: handleHttp, dispose: cleaned }
    },
  })

  await preparing
  const disposed = listener.dispose()
  events.emit('ready')
  await disposed
  assert.equal(open.mock.callCount(), 0)
  assert.equal(cleaned.mock.callCount(), 1)
  assert.equal(app.http.address(), null)
})

test('cancels preparation immediately and disposes a handler that arrives after cancellation', {
  timeout: 5_000,
}, async (t) => {
  const app = new Context()
  const events = new EventEmitter()
  const started = once(events, 'started', { signal: t.signal })
  const released = once(events, 'release')
  const opened = t.mock.fn()
  const listenerReady = await app.plugin(http).await()
  const listener = app.plugin(httpListener, {
    host,
    port: 0,
    async prepare(server, handleHttp, signal) {
      server.on('listening', opened)
      events.emit('started', signal)
      await released
      return { handle: handleHttp, dispose: () => { events.emit('cleaned') } }
    },
  })
  const cleaned = once(events, 'cleaned', { signal: t.signal })
  try {
    const [signal] = await started
    const disposed = listener.dispose()
    await Promise.race([
      disposed,
      once(AbortSignal.timeout(1_000), 'abort').then(() => assert.fail('Listener still waiting for preparation')),
    ])
    assert.equal(signal?.aborted, true)
    assert.equal(listenerReady.ctx.http.address(), null)
    const replacement = app.plugin(httpListener, { host, port: 0 })
    await replacement.await()
    assert.ok(app.http.address())
    events.emit('release')
    await cleaned
    assert.equal(opened.mock.callCount(), 0)
    assert.ok(app.http.address())
  } finally {
    events.emit('release')
    await app.fiber.dispose()
    await cleaned
  }
})

test('reports a preparation error after cancellation and ignores the expected abort reason', async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const report = t.mock.method(app.logger, 'error', () => {})
  const cleanupFailure = new Error('adapter cleanup failed')
  for (const outcome of ['signal reason', 'Node abort', 'independent error']) {
    const events = new EventEmitter()
    const started = once(events, 'started', { signal: AbortSignal.timeout(1_000) })
    const released = once(events, 'release')
    t.after(() => { events.emit('release') })
    const listener = app.plugin(httpListener, {
      host,
      port: 0,
      async prepare(_server, _handleHttp, signal) {
        assert.ok(signal)
        const finish = outcome === 'Node abort' ? once(events, 'release', { signal }) : released
        events.emit('started')
        await finish
        if (outcome === 'independent error') throw cleanupFailure
        assert.ok(signal.aborted)
        throw signal.reason
      },
    })
    await started
    await listener.dispose()
    events.emit('release')
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(report.mock.calls.map(call => call.arguments), [[cleanupFailure]])
})

test('retiring the HTTP provider during preparation prevents the old listener from binding', {
  timeout: 5_000,
}, async (t) => {
  const app = new Context()
  const events = new EventEmitter()
  t.after(() => {
    events.emit('ready')
    return app.fiber.dispose()
  })
  const provider = await app.plugin(http).await()
  const preparing = once(events, 'preparing', { signal: AbortSignal.timeout(3_000) })
  const open = t.mock.fn()
  const cleaned = t.mock.fn()
  const listener = app.plugin(httpListener, {
    host,
    port: 0,
    async prepare(server, handleHttp) {
      const ready = once(events, 'ready')
      server.on('listening', open)
      events.emit('preparing')
      await ready
      return { handle: handleHttp, dispose: cleaned }
    },
  })

  await preparing
  const disposed = provider.dispose()
  events.emit('ready')
  await disposed
  await listener.await()
  assert.equal(open.mock.callCount(), 0)
  assert.equal(cleaned.mock.callCount(), 1)
})

test('listener disposal drains active responses before closing the prepared handler', { timeout: 5_000 }, async (t) => {
  const app = new Context()
  const events = new EventEmitter()
  t.after(() => {
    events.emit('release')
    return app.fiber.dispose()
  })
  await app.plugin(http).await()
  const received = once(events, 'received')
  const cleaned = t.mock.fn()
  app.http.route('GET', '/slow', async (request) => {
    const release = once(events, 'release')
    events.emit('received')
    await release
    assert.equal(cleaned.mock.callCount(), 0)
    request.body = 'finished'
  })
  const listener = await app.plugin(httpListener, {
    host,
    port: 0,
    prepare(_server, handleHttp) {
      return { handle: handleHttp, dispose: cleaned }
    },
  }).await()
  const response = fetch(`${origin(app.http)}/slow`)
  await received
  const disposed = listener.dispose()
  events.emit('release')
  assert.equal(await (await response).text(), 'finished')
  await disposed
  assert.equal(cleaned.mock.callCount(), 1)
})

test('hands only unanswered route misses to the listener fallback after Koa unwinds', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()

  app.http.use(async (request, next) => {
    if (request.path === '/read') {
      for await (const _ of request.req) {
        // Drain the body before continuing the Koa chain.
      }
    }
    await next()
    request.set('x-koa', 'after-next')
    if (request.path === '/middleware-404') request.status = 404
  })
  app.http.route('GET', '/api/missing-user', (request) => {
    request.status = 404
    request.body = 'missing user'
  })

  const listener = await app.plugin(httpListener, {
    host,
    port: 0,
    prepare(_server, handle) {
      return {
        handle,
        onRouteMiss(_request, response) {
          response.setHeader('x-handler', 'fallback')
          response.end('page')
        },
      }
    },
  }).await()
  const url = origin(app.http)
  const page = await fetch(`${url}/page`)
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('x-koa'), 'after-next')
  assert.equal(page.headers.get('x-handler'), 'fallback')
  assert.equal(await page.text(), 'page')

  const missingUser = await fetch(`${url}/api/missing-user`)
  assert.equal(missingUser.status, 404)
  assert.equal(await missingUser.text(), 'missing user')
  const explicit = await fetch(`${url}/middleware-404`)
  assert.equal(explicit.status, 404)
  assert.equal(explicit.headers.get('x-handler'), null)
  await explicit.text()
  for (const body of ['', 'already read by Koa']) {
    const consumed = await fetch(`${url}/read`, { method: 'POST', body })
    const status = consumed.status
    await consumed.text()
    assert.equal(status, 404)
    assert.equal(consumed.headers.get('x-handler'), null)
  }
  const untouched = await fetch(`${url}/page`, { method: 'POST', body: '' })
  assert.equal(untouched.headers.get('x-handler'), 'fallback')
  assert.equal(await untouched.text(), 'page')

  await listener.dispose()
  await app.plugin(httpListener, { host, port: 0 }).await()
  const plain = await fetch(`${origin(app.http)}/page`)
  assert.equal(plain.status, 404)
  assert.equal(plain.headers.get('x-handler'), null)
  await plain.text()
})

for (const mode of ['handle', 'onRouteMiss']) {
  test(`invokes PreparedHttp.${mode} with the adapter as its receiver`, async t => {
    const app = new Context()
    t.after(() => app.fiber.dispose())
    await app.plugin(http).await()
    await app.plugin(httpListener, {
      host,
      port: 0,
      prepare(_server, handleHttp) {
        const adapter = {
          message: 'prepared response',
          /** @type {import('@ainess/http').HttpHandler} */
          respond(_request, response) {
            response.end(this.message)
          },
          /** @type {import('@ainess/http').HttpHandler} */
          handle(request, response) {
            if (mode === 'handle') return this.respond(request, response)
            return handleHttp(request, response)
          },
          /** @type {import('@ainess/http').HttpHandler} */
          onRouteMiss(request, response) {
            return this.respond(request, response)
          },
        }
        return adapter
      },
    }).await()
    const response = await fetch(origin(app.http))
    assert.deepEqual([response.status, await response.text()], [200, 'prepared response'])
  })
}

test('a response that stays open is disconnected at the shutdown deadline', { timeout: 5_000 }, async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  app.http.route('GET', '/events', (request) => {
    const stream = new PassThrough()
    request.body = stream
    stream.write('started')
  })
  const listener = await app.plugin(httpListener, { host, port: 0, shutdownTimeoutMs: 25 }).await()
  const response = await fetch(`${origin(app.http)}/events`)
  assert.ok(response.body)
  const reader = response.body.getReader()
  const first = await reader.read()
  assert.equal(new TextDecoder().decode(first.value), 'started')

  await listener.dispose()
  await assert.rejects(reader.read(), TypeError)
  assert.equal(app.http.address(), null)
})
