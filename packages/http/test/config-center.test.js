import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { Agent, createServer, get } from 'node:http'
import { connect, Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { http, httpListener } from '@ainess/http'
import { httpListenerFromConfig, httpFromConfig } from '@ainess/http/config-center'
import { Context } from '@deepseek-ai/cordis'
import { configCenter } from '../../config-center-client/dist/index.js'
import {
  configMessageFrames, configWatchMethod, decodeConfigWatchRequest, encodeConfigMessage,
} from '../../config-center-client/dist/protocol.js'
import { RpcMode, RpcServer } from '../../rpc/dist/index.js'
import { copyInstallation } from '../../runtime/test/copy-installation.js'

/** @typedef {import('../../config-center-client/dist/index.js').ConfigValue} ConfigValue */

const host = '127.0.0.1'
const namespace = 'http'
const directory = new URL('./fixtures/controllers/', import.meta.url)

function gate() {
  let release = () => {}
  const promise = new Promise(resolve => { release = () => resolve(undefined) })
  return { promise, release: () => release() }
}

/** @param {import('node:test').TestContext} t @param {Record<string, ConfigValue>} initial */
async function watch(t, initial) {
  const changes = new EventEmitter()
  const errors = new EventEmitter()
  const scopes = /** @type {Set<AbortSignal>} */ (new Set())
  const server = await RpcServer.listen({
    host, port: 0,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ data, signal }) {
        const selected = decodeConfigWatchRequest(data).subscriptions[0].paths[0][0]
        const updates = on(changes, selected, { signal })
        scopes.add(signal)
        try {
          let revision = 0
          yield* configMessageFrames(encodeConfigMessage({
            type: 'snapshot', epoch: namespace, revision,
            configs: [{ namespace, values: [{ path: [selected], value: initial[selected] }] }],
          }))
          for await (const [value] of updates) {
            yield* configMessageFrames(encodeConfigMessage({
              type: 'delta', epoch: namespace, revision: ++revision, namespace,
              changes: [{ op: 'set', path: [selected], value }],
            }))
          }
        } catch (error) {
          if (!signal.aborted) throw error
        } finally {
          await updates.return?.()
          scopes.delete(signal)
        }
      },
    }],
  })
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await server.close()
  })
  const center = configCenter({ address: server.address, onError: error => errors.emit('failure', error) })
  const provider = await app.plugin(center).await()
  return { app, center, provider, changes, errors, scopes }
}

/**
 * @param {number} port @param {string} path @param {Agent} [agent]
 * @param {import('node:http').OutgoingHttpHeaders} [headers]
 * @returns {Promise<{status: number | undefined, local: number | undefined}>}
 */
function request(port, path, agent, headers) {
  return new Promise((resolve, reject) => {
    get({ host, port, path, agent, headers }, (response) => {
      const local = response.socket.localPort
      response.resume()
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode, local }))
    }).on('error', reject)
  })
}

/** @param {AbortSignal} signal @param {() => boolean | Promise<boolean>} condition */
async function until(signal, condition) {
  while (!await condition()) await delay(5, undefined, { signal })
}

/** @param {ReturnType<typeof createServer>} server */
async function listen(server) {
  server.listen(0, host)
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return address.port
}

/** @param {ReturnType<typeof createServer>} server */
function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve(undefined)))
}

test('HTTP merges nested code options and replaces routes through the existing TCP listener', { timeout: 8_000 }, async t => {
  const { app, changes, errors, scopes } = await watch(t, {
    plugin: { controllers: { prefix: '/api' }, router: { ignoreTrailingSlash: true } },
    listener: { host, port: 0 },
  })
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  t.after(() => agent.destroy())
  await app.plugin(httpFromConfig({ namespace, paths: [['plugin']] }), {
    controllers: { directory },
    router: { caseSensitive: false },
  }).await()
  const service = app.http
  const route = app.http.route('GET', '/health', request => { request.body = 'up' })
  await app.plugin(httpListenerFromConfig({ namespace, paths: [['listener']] }), { shutdownTimeoutMs: 0 }).await()
  const address = service.address()
  assert.ok(address)
  const port = address.port
  const before = await request(port, '/API/', agent)
  assert.equal(before.status, 200)

  changes.emit('plugin', { controllers: { prefix: '/v2' }, router: { ignoreTrailingSlash: false } })
  await until(t.signal, async () => (await request(port, '/V2', agent)).status === 200)
  assert.deepEqual(await request(port, '/V2', agent), before)
  assert.equal((await request(port, '/API/', agent)).status, 404)
  assert.equal((await request(port, '/V2/', agent)).status, 404)
  assert.equal((await request(port, '/HEALTH', agent)).status, 200)
  assert.deepEqual(app.http.address(), address)

  const failure = once(errors, 'failure', { signal: t.signal })
  changes.emit('plugin', { controllers: { prefix: '/health' } })
  const [error] = await failure
  assert.match(String(error), /already declared/i)
  assert.equal((await request(port, '/V2', agent)).status, 200)
  await route()
  assert.equal((await request(port, '/HEALTH', agent)).status, 404)

  await app.fiber.dispose()
  await until(t.signal, () => !scopes.size)
  await assert.rejects(request(port, '/V2', new Agent()), { code: 'ECONNREFUSED' })
})

test('HTTP rejects a replacement that cannot activate and applies the latest configuration', { timeout: 5_000 }, async t => {
  const { app, changes, errors } = await watch(t, { plugin: { controllers: { prefix: '/old' } } })
  await app.plugin(httpFromConfig({ namespace, paths: [['plugin']] }), {
    controllers: { directory },
    switchTimeoutMs: 250,
  }).await()
  await app.plugin(httpListener, { host, port: 0, shutdownTimeoutMs: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const controller = new EventEmitter()
  app.on('internal/plugin', fiber => {
    if (Object.hasOwn(fiber.inject, 'missingControllerService')) controller.emit('waiting')
  })
  const signal = AbortSignal.timeout(1_500)
  const waiting = once(controller, 'waiting', { signal })
  changes.emit('plugin', { controllers: { prefix: '/blocked', inject: ['missingControllerService'] } })
  await waiting
  assert.equal((await request(address.port, '/old')).status, 200)
  const timedOut = once(errors, 'failure', { signal })
  changes.emit('plugin', { controllers: { prefix: '/latest' } })
  assert.match(String((await timedOut)[0]), /HTTP route update timed out/)
  await until(signal, async () => (await request(address.port, '/latest')).status === 200)
  assert.equal((await request(address.port, '/blocked')).status, 404)
  assert.deepEqual(app.http.address(), address)
})

test('HTTP bounds the retired SSE drain so it can apply another configuration', { timeout: 5_000 }, async t => {
  const { app, changes } = await watch(t, {
    plugin: { router: { ignoreTrailingSlash: false, caseSensitive: true } },
  })
  await app.plugin(httpFromConfig({ namespace, paths: [['plugin']] }), { switchTimeoutMs: 300 }).await()
  const events = new PassThrough()
  const released = gate()
  /** @type {import('node:http').ServerResponse | undefined} */
  let active
  app.http.route('GET', '/items', request => { request.body = 'items' })
  app.http.route('GET', '/events', request => {
    active = request.res
    active.once('close', released.release)
    request.type = 'text/event-stream'
    request.body = events
    events.write('data: open\n\n')
  })
  await app.plugin(httpListener, { host, port: 0, shutdownTimeoutMs: 0 }).await()
  const address = app.http.address()
  assert.ok(address)

  try {
    const signal = AbortSignal.timeout(1_500)
    const response = await fetch(`http://${host}:${address.port}/events`, { signal: t.signal })
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
    assert.ok(response.body)
    const reader = response.body.getReader()
    assert.equal(Buffer.from((await reader.read()).value ?? []).toString(), 'data: open\n\n')
    assert.ok(active)
    assert.ok(active.listenerCount('close') <= active.getMaxListeners(), 'one application cleanup must fit')
    changes.emit('plugin', { router: { ignoreTrailingSlash: true, caseSensitive: true } })
    await until(signal, async () => (await request(address.port, '/items/')).status === 200)
    changes.emit('plugin', { router: { ignoreTrailingSlash: true, caseSensitive: false } })
    await until(signal, async () => (await request(address.port, '/ITEMS/')).status === 200)
    await assert.rejects(reader.read(), TypeError)
    await released.promise
    assert.deepEqual(app.http.address(), address)
  } finally {
    events.end()
  }
})

test('HTTP route generations release a response when the listener fallback takes over', { timeout: 6_000 }, async t => {
  const { app, changes } = await watch(t, {
    plugin: { router: { ignoreTrailingSlash: false, caseSensitive: true } },
  })
  await app.plugin(httpFromConfig({ namespace, paths: [['plugin']] }), { switchTimeoutMs: 3_000 }).await()
  const beforeFallback = gate()
  const finishFallback = gate()
  const requests = new EventEmitter()
  app.http.use(async (request, next) => {
    if (request.path === '/fallback') {
      requests.emit('waiting')
      await beforeFallback.promise
    }
    await next()
  })
  app.http.route('GET', '/items', request => { request.body = 'items' })
  await app.plugin(httpListener, {
    host, port: 0, shutdownTimeoutMs: 0,
    prepare: (_server, handleHttp) => ({
      handle: handleHttp,
      async onRouteMiss(request, response) {
        if (request.url !== '/fallback') {
          response.writeHead(404).end()
          return
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('data: fallback open\n\n')
        await Promise.race([finishFallback.promise, once(response, 'close')])
        if (!response.destroyed) response.end('data: fallback finished\n\n')
      },
    }),
  }).await()
  const address = app.http.address()
  assert.ok(address)

  try {
    const waiting = once(requests, 'waiting', { signal: t.signal })
    const opening = fetch(`http://${host}:${address.port}/fallback`, { signal: t.signal })
    void opening.catch(() => {})
    await waiting
    const signal = AbortSignal.timeout(1_500)
    changes.emit('plugin', { router: { ignoreTrailingSlash: true, caseSensitive: true } })
    await until(signal, async () => (await request(address.port, '/items/')).status === 200)

    beforeFallback.release()
    const response = await opening
    assert.ok(response.body)
    const reader = response.body.getReader()
    assert.equal(Buffer.from((await reader.read()).value ?? []).toString(), 'data: fallback open\n\n')

    changes.emit('plugin', { router: { ignoreTrailingSlash: true, caseSensitive: false } })
    await until(signal, async () => (await request(address.port, '/ITEMS/')).status === 200)
    finishFallback.release()
    assert.equal(Buffer.from((await reader.read()).value ?? []).toString(), 'data: fallback finished\n\n')
    assert.equal((await reader.read()).done, true)
    assert.deepEqual(app.http.address(), address)
  } finally {
    beforeFallback.release()
    finishFallback.release()
  }
})

test('HTTP cancels pending routing startup when configuration is withdrawn and starts again when it returns', {
  timeout: 6_000,
}, async t => {
  const { app, center, provider, scopes } = await watch(t, { plugin: { controllers: { prefix: '/restored' } } })
  const routing = app.plugin(httpFromConfig({ namespace, paths: [['plugin']] }), {
    controllers: { directory, inject: ['httpConfigRouteDependency'] },
  })
  await until(t.signal, () => scopes.size === 1)
  assert.equal(app.get('http'), undefined)

  const withdrawing = provider.dispose()
  try {
    await until(t.signal, () => !scopes.size)
    await Promise.race([withdrawing, delay(1_000, undefined, { signal: t.signal, ref: false }).then(() => {
      assert.fail('Configuration withdrawal is waiting for the pending HTTP generation')
    })])
  } catch (error) {
    await routing.dispose()
    await withdrawing
    throw error
  }
  assert.equal(app.get('http'), undefined)

  app.provide('httpConfigRouteDependency', true)
  await app.plugin(center).await()
  await routing.await()
  await app.plugin(httpListener, { host, port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  assert.equal((await request(address.port, '/restored')).status, 200)
})

test('HTTP keeps its listener after a bind failure, then switches to a ready address and stops', {
  timeout: 8_000,
}, async t => {
  const { app, changes, errors, scopes } = await watch(t, { plugin: {}, listener: { host, port: 0 } })
  const occupied = createServer()
  t.after(() => close(occupied))
  const blockedPort = await listen(occupied)
  await app.plugin(http).await()
  app.http.route('GET', '/health', request => { request.body = 'up' })
  await app.plugin(httpListenerFromConfig({ namespace, paths: [['listener']] }), { shutdownTimeoutMs: 0 }).await()
  const initial = app.http.address()
  assert.ok(initial)

  const failure = once(errors, 'failure', { signal: t.signal })
  changes.emit('listener', { host, port: blockedPort })
  const [error] = await failure
  assert.equal(error.code, 'EADDRINUSE')
  assert.deepEqual(app.http.address(), initial)
  assert.equal((await request(initial.port, '/health')).status, 200)

  const free = createServer()
  const nextPort = await listen(free)
  await close(free)
  changes.emit('listener', { host, port: nextPort })
  await until(t.signal, () => app.http.address()?.port === nextPort)
  assert.equal((await request(nextPort, '/health')).status, 200)
  await assert.rejects(request(initial.port, '/health', new Agent()), { code: 'ECONNREFUSED' })
  await app.fiber.dispose()
  await until(t.signal, () => !scopes.size)
  await assert.rejects(request(nextPort, '/health', new Agent()), { code: 'ECONNREFUSED' })
})

test('HTTP cancels a bound replacement stuck in prepare and applies the latest listener address', {
  timeout: 6_000,
}, async t => {
  const reservation = createServer()
  const replacement = createServer()
  t.after(async () => { await Promise.all([reservation, replacement].filter(server => server.listening).map(close)) })
  const blockedPort = await listen(reservation)
  const latestPort = await listen(replacement)
  const { app, changes, errors } = await watch(t, { listener: { host, port: 0 } })
  const hold = gate()
  const preparation = new EventEmitter()
  await app.plugin(http).await()
  app.http.route('GET', '/ready', request => { request.body = 'ready' })
  await app.plugin(httpListenerFromConfig({ namespace, paths: [['listener']] }), {
    replacementTimeoutMs: 300,
    shutdownTimeoutMs: 0,
    async prepare(_server, handleHttp, _signal, bind) {
      const address = await bind?.()
      if (address?.port === blockedPort) {
        preparation.emit('bound')
        await hold.promise
        return { handle: handleHttp, dispose() { preparation.emit('discarded') } }
      }
      return { handle: handleHttp }
    },
  }).await()
  const before = app.http.address()
  assert.ok(before)
  await Promise.all([close(reservation), close(replacement)])

  try {
    const signal = AbortSignal.timeout(1_500)
    const bound = once(preparation, 'bound', { signal })
    changes.emit('listener', { host, port: blockedPort })
    await bound
    assert.equal((await request(before.port, '/ready')).status, 200)
    assert.equal((await request(blockedPort, '/ready')).status, 503)

    const failed = once(errors, 'failure', { signal })
    changes.emit('listener', { host, port: latestPort })
    assert.match(String((await failed)[0]), /HTTP listener replacement timed out/)
    await until(signal, () => app.http.address()?.port === latestPort)
    assert.equal((await request(latestPort, '/ready')).status, 200)
    await assert.rejects(request(blockedPort, '/ready'), { code: 'ECONNREFUSED' })
    const discarded = once(preparation, 'discarded', { signal })
    hold.release()
    await discarded
  } finally {
    hold.release()
  }
})

test('HTTP updates routes behind a fixed listener while an upgrade and an accepted request continue', {
  timeout: 8_000,
}, async t => {
  const { app, changes } = await watch(t, { plugin: { controllers: { prefix: '/api' } } })
  await app.plugin(httpFromConfig({ namespace, paths: [['plugin']] }), { controllers: { directory } }).await()

  const entered = new EventEmitter()
  const release = gate()
  app.http.use(async (request, next) => {
    if (request.path === '/api') {
      entered.emit('request')
      await release.promise
    }
    await next()
  })
  app.http.registerUpgrade(({ request, socket, signal }) => {
    if (request.url !== '/probe') return false
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: probe\r\n\r\n')
    socket.on('data', data => socket.write(data))
    signal.addEventListener('abort', () => socket.end(), { once: true })
    return true
  })
  await app.plugin(httpListener, { host, port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)

  const upgrade = get({ host, port: address.port, path: '/probe', headers: { connection: 'Upgrade', upgrade: 'probe' } })
  const [response, socket] = await once(upgrade, 'upgrade', { signal: t.signal })
  assert.equal(response.statusCode, 101)
  try {
    const accepted = once(entered, 'request', { signal: t.signal })
    const pending = request(address.port, '/api')
    await accepted
    changes.emit('plugin', { controllers: { prefix: '/v2' } })
    await until(t.signal, async () => (await request(address.port, '/v2')).status === 200)
    const echoed = once(socket, 'data', { signal: t.signal })
    socket.write('upgrade continues')
    assert.equal(String((await echoed)[0]), 'upgrade continues')
    release.release()
    assert.equal((await pending).status, 200)
    assert.equal((await request(address.port, '/api')).status, 404)
  } finally {
    release.release()
    socket.destroy()
  }
})

for (const configuredListener of [false, true]) {
  test(`HTTP keeps the native Koa fallback on a ${configuredListener ? 'configured' : 'fixed'} listener`, {
    timeout: 6_000,
  }, async t => {
    const { app, changes } = await watch(t, {
      plugin: { controllers: { prefix: '/before' } }, listener: { host, port: 0 },
    })
    /** @type {import('@ainess/http').HttpPrepare} */
    const prepare = (_server, handleHttp) => {
      const requests = new WeakSet()
      return {
        handle(request, response) {
          requests.add(request)
          return handleHttp(request, response)
        },
        async onRouteMiss(request, response) {
          assert.ok(requests.has(request))
          const chunks = []
          for await (const chunk of request) chunks.push(chunk)
          response.end(Buffer.concat(chunks))
        },
      }
    }
    await app.plugin(httpFromConfig({ namespace, paths: [['plugin']] }), { controllers: { directory } }).await()
    app.http.route('POST', '/explicit-404', request => { request.status = 404 })
    if (configuredListener) {
      await app.plugin(httpListenerFromConfig({ namespace, paths: [['listener']] }), { prepare }).await()
    } else {
      await app.plugin(httpListener, { host, port: 0, prepare }).await()
    }
    const address = app.http.address()
    assert.ok(address)
    const origin = `http://${host}:${address.port}`
    const post = (/** @type {string} */ path) => fetch(origin + path, { method: 'POST', body: 'untouched body' })
    assert.equal(await (await post('/unclaimed')).text(), 'untouched body')
    assert.equal((await post('/explicit-404')).status, 404)

    changes.emit('plugin', { controllers: { prefix: '/after' } })
    await until(t.signal, async () => (await request(address.port, '/after')).status === 200)
    assert.equal(await (await post('/unclaimed')).text(), 'untouched body')
    assert.equal((await post('/explicit-404')).status, 404)
    assert.deepEqual(app.http.address(), address)
  })
}

test('HTTP withdraws replayed routes from retired generations without interrupting a chosen handler', {
  timeout: 6_000,
}, async t => {
  const { app, changes } = await watch(t, { plugin: { controllers: { prefix: '/old' } } })
  await app.plugin(httpFromConfig({ namespace, paths: [['plugin']] }), { controllers: { directory } }).await()
  const requests = new EventEmitter()
  const lookup = gate()
  const response = gate()
  app.http.use(async (request, next) => {
    if (request.path === '/app-route' && request.query.hold === 'lookup') {
      requests.emit('unrouted')
      await lookup.promise
    }
    await next()
  })
  const owner = await app.plugin({
    inject: ['http'],
    apply(ctx) {
      ctx.http.route('GET', '/app-route', async request => {
        if (request.query.hold === 'response') {
          requests.emit('routed')
          await response.promise
        }
        request.body = 'ready'
      })
    },
  }).await()
  await app.plugin(httpListener, { host, port: 0, shutdownTimeoutMs: 0 }).await()
  const address = app.http.address()
  assert.ok(address)

  try {
    const held = ['unrouted', 'routed'].map(kind => once(requests, kind, { signal: t.signal }))
    const unchosen = request(address.port, '/app-route?hold=lookup')
    const chosen = request(address.port, '/app-route?hold=response')
    await Promise.all(held)
    changes.emit('plugin', { controllers: { prefix: '/new' } })
    await until(t.signal, async () => (await request(address.port, '/new')).status === 200)

    await owner.dispose()
    assert.equal((await request(address.port, '/app-route')).status, 404)
    lookup.release()
    response.release()
    assert.equal((await chosen).status, 200)
    assert.equal((await unchosen).status, 404)
  } finally {
    lookup.release()
    response.release()
  }
})

test('stopping HTTP cancels a staged listener and releases the active address', { timeout: 8_000 }, async t => {
  const { app, changes, scopes } = await watch(t, { listener: { host, port: 0 } })
  const preparation = new EventEmitter()
  const release = gate()
  let preparations = 0
  const disposed = /** @type {number[]} */ ([])
  await app.plugin(http).await()
  app.http.route('GET', '/health', request => { request.body = 'up' })
  await app.plugin(httpListenerFromConfig({ namespace, paths: [['listener']] }), {
    shutdownTimeoutMs: 0,
    async prepare(_server, handle, _signal, bind) {
      const attempt = ++preparations
      if (attempt === 2) {
        assert.ok(bind)
        await bind()
        preparation.emit('bound')
        await release.promise
      }
      return { handle, dispose: () => { disposed.push(attempt) } }
    },
  }).await()
  const initial = app.http.address()
  assert.ok(initial)

  try {
    const free = createServer()
    const nextPort = await listen(free)
    await close(free)
    const bound = once(preparation, 'bound', { signal: t.signal })
    changes.emit('listener', { host, port: nextPort })
    await bound
    assert.equal((await request(nextPort, '/health')).status, 503)
    assert.equal((await request(initial.port, '/health')).status, 200)
    await app.fiber.dispose()
    await until(t.signal, () => scopes.size === 0)
    assert.deepEqual(disposed, [1])
    await assert.rejects(request(initial.port, '/health', new Agent()), { code: 'ECONNREFUSED' })
    await assert.rejects(request(nextPort, '/health', new Agent()), { code: 'ECONNREFUSED' })
    release.release()
    await until(t.signal, () => disposed.length === 2)
    assert.deepEqual(disposed, [1, 2])
  } finally {
    release.release()
  }
})

test('HTTP can pin its assigned port and apply a new shutdown timeout without rebinding', { timeout: 6_000 }, async t => {
  const { app, changes, errors } = await watch(t, { listener: { host, port: 0, shutdownTimeoutMs: 2_000 } })
  await app.plugin(http).await()
  const entered = new EventEmitter()
  const release = gate()
  app.http.route('GET', '/pending', async request => {
    entered.emit('request')
    await release.promise
    request.body = 'ready'
  })
  const listener = await app.plugin(httpListenerFromConfig({ namespace, paths: [['listener']] })).await()
  const address = app.http.address()
  assert.ok(address)
  const binds = t.mock.method(Server.prototype, 'listen')

  try {
    const accepted = once(entered, 'request', { signal: t.signal })
    const response = request(address.port, '/pending').catch(error => error)
    await accepted
    const report = once(errors, 'failure', { signal: AbortSignal.timeout(150) })
    changes.emit('listener', { host, port: address.port, shutdownTimeoutMs: 0 })
    await assert.rejects(report.then(([error]) => assert.fail(String(error))), { name: 'AbortError' })
    assert.equal(binds.mock.callCount(), 0)
    assert.deepEqual(app.http.address(), address)

    await Promise.race([
      listener.dispose(),
      delay(750, undefined, { ref: false }).then(() => assert.fail('The shutdown timer did not apply the new timeout')),
    ])
    assert.ok((await response) instanceof Error)
  } finally {
    release.release()
  }
})

test('HTTP mounts a configured listener from another installation of the same version', { timeout: 6_000 }, async t => {
  const { app } = await watch(t, { listener: { host, port: 0 } })
  const copy = await copyInstallation(t, new URL('../', import.meta.url))
  /** @type {typeof import('@ainess/http/config-center')} */
  const installed = await import(new URL('config-center.js', copy).href)
  await app.plugin(http).await()
  app.http.route('GET', '/health', request => { request.body = 'ok' })
  await app.plugin(installed.httpListenerFromConfig({ namespace, paths: [['listener']] })).await()
  const address = app.http.address()
  assert.ok(address)
  assert.equal((await request(address.port, '/health')).status, 200)
})

for (const failRefresh of [false, true]) {
  const title = failRefresh ? 'keeps the old address when reconciling upgrades at publication fails'
    : 'retains an upgrade registered just before publishing the replacement address'
  test(`HTTP ${title}`, { timeout: 6_000 }, async t => {
    const { app, changes, errors } = await watch(t, { listener: { host, port: 0 } })
    await app.plugin(http).await()
    const reservation = createServer()
    const nextPort = await listen(reservation)
    await close(reservation)

    const registered = new EventEmitter()
    const retired = gate()
    const discarded = gate()
    const accepted = gate()
    const release = gate()
    const failure = new Error('Upgrade listener observer failed')
    t.after(release.release)
    app.http.route('GET', '/old-request', async request => {
      accepted.release()
      await release.promise
      request.body = 'complete'
    })
    let preparations = 0
    await app.plugin(httpListenerFromConfig({ namespace, paths: [['listener']] }), {
      async prepare(server, handle, _signal, bind) {
        assert.ok(bind)
        await bind()
        const replacing = ++preparations === 2
        if (replacing) server.once('removeListener', event => {
          assert.equal(event, 'upgrade')
          // Run after opening the candidate and before its address is published.
          queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => {
            if (failRefresh) server.on('newListener', event => { if (event === 'upgrade') throw failure })
            app.http.registerUpgrade(({ socket }) => {
              socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
              return true
            })
            registered.emit('upgrade', app.http.address()?.port)
          })))
        })
        return { handle, dispose: replacing ? discarded.release : retired.release }
      },
    }).await()
    const address = app.http.address()
    assert.ok(address)
    const upgrade = { connection: 'Upgrade', upgrade: 'probe' }
    /** @param {number} port */
    const assertClosedPort = async port => {
      const socket = connect({ host, port })
      try {
        await assert.rejects(once(socket, 'connect', { signal: t.signal }), { code: 'ECONNREFUSED' })
      } finally {
        socket.destroy()
      }
    }
    const pending = request(address.port, '/old-request')
    try {
      await accepted.promise
      const registering = once(registered, 'upgrade', { signal: t.signal })
      const rejected = failRefresh ? once(errors, 'failure', { signal: t.signal }) : undefined
      changes.emit('listener', { host, port: nextPort })
      assert.deepEqual(await registering, [address.port])

      if (rejected) {
        const result = await Promise.race([rejected, until(t.signal, () => app.http.address()?.port === nextPort)
          .then(() => assert.fail('Published the replacement without reconciling upgrades'))])
        assert.deepEqual(result, [failure])
        await discarded.promise
        assert.deepEqual(app.http.address(), address)
        assert.equal((await request(address.port, '/', undefined, upgrade)).status, 403)
        await assertClosedPort(nextPort)
      } else {
        await until(t.signal, () => app.http.address()?.port === nextPort)
        assert.equal((await request(nextPort, '/', undefined, upgrade)).status, 403)
      }

      release.release()
      assert.equal((await pending).status, 200)
      if (!failRefresh) {
        await retired.promise
        await assertClosedPort(address.port)
      }
    } finally {
      release.release()
      await pending
    }
  })
}

test('HTTP retains an upgrade registered synchronously by the replacement listener observer', { timeout: 6_000 }, async t => {
  const { app, changes } = await watch(t, { listener: { host, port: 0 } })
  await app.plugin(http).await()
  const reservation = createServer()
  const nextPort = await listen(reservation)
  await close(reservation)
  const remove = app.http.registerUpgrade(() => false)
  const registered = new EventEmitter()
  let preparations = 0
  await app.plugin(httpListenerFromConfig({ namespace, paths: [['listener']] }), {
    async prepare(server, handle, _signal, bind) {
      assert.ok(bind)
      await bind()
      if (++preparations === 1) return { handle }
      server.once('removeListener', event => {
        assert.equal(event, 'upgrade')
        app.http.registerUpgrade(({ socket }) => {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return true
        })
        registered.emit('upgrade', app.http.address()?.port)
      })
      return {
        handle,
        get onUpgrade() {
          // Keep the dispatcher through open(), then remove its last registration before publication.
          queueMicrotask(() => { void remove() })
          return undefined
        },
      }
    },
  }).await()
  const address = app.http.address()
  assert.ok(address)
  const registering = once(registered, 'upgrade', { signal: t.signal })
  changes.emit('listener', { host, port: nextPort })
  assert.deepEqual(await registering, [address.port])
  await until(t.signal, () => app.http.address()?.port === nextPort)
  const upgrade = { connection: 'Upgrade', upgrade: 'probe' }
  assert.equal((await request(nextPort, '/', undefined, upgrade)).status, 403)
})

test('HTTP publishes Controller-owned Upgrade handlers with their route candidate', { timeout: 8_000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'http-config-controllers-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  for (const name of ['old', 'new']) {
    const folder = join(base, name)
    await mkdir(folder)
    await writeFile(join(folder, 'index.controller.mjs'), `
export default (ctx) => {
  ctx.http.registerUpgrade(({ request, socket }) => {
    if (request.url !== '/${name}' && request.url !== '/shared') return false
    socket.end('HTTP/1.1 403 Forbidden\\r\\nConnection: close\\r\\nContent-Length: 0\\r\\n\\r\\n')
    return true
  })
  return { method: 'GET', middlewares: [request => { request.body = ctx.http.address()?.port }] }
}
`)
  }
  const { app, changes } = await watch(t, { plugin: { controllers: { directory: join(base, 'old') } } })
  await app.plugin(httpFromConfig({ namespace, paths: [['plugin']] })).await()
  const removeEarly = app.http.registerUpgrade(({ request, socket }) => {
    if (request.url !== '/shared') return false
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return true
  })
  await app.plugin(httpListener, { host, port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  assert.equal(await (await fetch(`http://${host}:${address.port}/`)).text(), String(address.port))

  const headers = { connection: 'Upgrade', upgrade: 'probe' }
  assert.equal((await request(address.port, '/old', undefined, headers)).status, 403)
  assert.equal((await request(address.port, '/shared', undefined, headers)).status, 403)
  assert.equal((await request(address.port, '/new', undefined, headers)).status, 404)
  changes.emit('plugin', { controllers: { directory: join(base, 'new') } })
  await until(t.signal, async () => (await request(address.port, '/new', undefined, headers)).status === 403)
  assert.equal((await request(address.port, '/old', undefined, headers)).status, 404)
  assert.equal((await request(address.port, '/shared', undefined, headers)).status, 401)

  const removeLate = app.http.registerUpgrade(({ request, socket }) => {
    if (request.url !== '/shared') return false
    socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return true
  })
  await removeEarly()
  assert.equal((await request(address.port, '/shared', undefined, headers)).status, 403)
  changes.emit('plugin', { controllers: { directory: join(base, 'old') } })
  await until(t.signal, async () => (await request(address.port, '/old', undefined, headers)).status === 403)
  assert.equal((await request(address.port, '/new', undefined, headers)).status, 404)
  assert.equal((await request(address.port, '/shared', undefined, headers)).status, 409)
  await removeLate()
  assert.equal((await request(address.port, '/shared', undefined, headers)).status, 403)
  assert.deepEqual(app.http.address(), address)
})

test('HTTP retains a route registered synchronously by an Upgrade listener observer during publication', {
  timeout: 6_000,
}, async t => {
  const controllers = await mkdtemp(join(tmpdir(), 'http-config-reentrant-'))
  t.after(() => rm(controllers, { recursive: true, force: true }))
  await writeFile(join(controllers, 'index.controller.mjs'), `
export default ctx => {
  ctx.http.registerUpgrade(() => false)
  return { method: 'GET', middlewares: [request => { request.body = 'next' }] }
}
`)
  const { app, changes } = await watch(t, { plugin: {} })
  await app.plugin(httpFromConfig({ namespace, paths: [['plugin']] })).await()
  await app.plugin(httpListener, {
    host, port: 0,
    prepare(server, handle) {
      server.on('newListener', event => {
        if (event === 'upgrade') app.http.route('GET', '/late', request => { request.body = 'registered' })
      })
      return { handle }
    },
  }).await()
  const address = app.http.address()
  assert.ok(address)
  changes.emit('plugin', { controllers: { directory: controllers } })
  await until(t.signal, async () => (await request(address.port, '/')).status === 200)
  assert.equal((await request(address.port, '/late')).status, 200)
})

test('HTTP can stop after closing a retired request whose middleware is still waiting', { timeout: 8_000 }, async t => {
  const { app, changes } = await watch(t, { plugin: { controllers: { prefix: '/old' } } })
  await app.plugin(httpFromConfig({ namespace, paths: [['plugin']] }), { controllers: { directory } }).await()
  const entered = new EventEmitter()
  const release = gate()
  app.http.use(async (request, next) => {
    if (request.path === '/old') {
      entered.emit('held')
      await release.promise
    }
    await next()
  })
  await app.plugin(httpListener, { host, port: 0, shutdownTimeoutMs: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  try {
    const accepted = once(entered, 'held', { signal: t.signal })
    const interrupted = request(address.port, '/old').catch(error => error)
    await accepted
    changes.emit('plugin', { controllers: { prefix: '/new' } })
    await until(t.signal, async () => (await request(address.port, '/new')).status === 200)
    const stopping = app.fiber.dispose()
    assert.ok((await interrupted) instanceof Error)
    assert.equal(await Promise.race([stopping.then(() => true), delay(750, false, { ref: false })]), true)
  } finally {
    release.release()
  }
})
