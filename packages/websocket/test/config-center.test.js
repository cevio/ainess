import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { websocketFromConfig, websocketListenerFromConfig } from '@ainess/websocket/config-center'
import { configCenter } from '@ainess/config-center-client'
import {
  configMessageFrames, configWatchMethod, decodeConfigWatchRequest, encodeConfigMessage,
} from '@ainess/config-center-client/protocol'
import { http, httpListener } from '@ainess/http'
import { RpcMode, RpcServer } from '@ainess/rpc'
import { websocket, websocketListener } from '@ainess/websocket'
import { websocketHttp } from '@ainess/websocket/http'
import { Context } from '@deepseek-ai/cordis'
import WebSocket from 'ws'
import { copyInstallation } from '../../runtime/test/copy-installation.js'

const host = '127.0.0.1'
const pluginConfig = { namespace: 'websocket', paths: [['plugin']] }
const listenerConfig = { namespace: 'websocket', paths: [['listener']] }

/** @typedef {import('@ainess/config-center-client').ConfigValue} ConfigValue */

/** @param {import('node:test').TestContext} t @param {Record<string, ConfigValue>} initial */
async function configure(t, initial) {
  const changes = new EventEmitter()
  const errors = new EventEmitter()
  const opened = new EventEmitter()
  const closed = new EventEmitter()
  const server = await RpcServer.listen({
    host, port: 0,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ data, signal }) {
        const { subscriptions } = decodeConfigWatchRequest(data)
        assert.equal(subscriptions.length, 1)
        const [{ namespace, paths }] = subscriptions
        const [[section]] = paths
        const updates = on(changes, section, { signal })
        opened.emit(section)
        let revision = 0
        try {
          yield* configMessageFrames(encodeConfigMessage({
            type: 'snapshot', epoch: 'websocket', revision,
            configs: [{ namespace, values: [{ path: [section], value: initial[section] }] }],
          }))
          for await (const [value] of updates) {
            yield* configMessageFrames(encodeConfigMessage({
              type: 'delta', epoch: 'websocket', revision: ++revision, namespace,
              changes: [{ op: 'set', path: [section], value }],
            }))
          }
        } catch (error) {
          if (!signal.aborted) throw error
        } finally {
          closed.emit(section)
        }
      },
    }],
  })
  const ctx = new Context()
  /** @type {Promise<void> | undefined} */
  let stopped
  const stop = () => stopped ??= ctx.fiber.dispose()
  t.after(async () => {
    try {
      await stop()
    } finally {
      await server.close()
    }
  })
  const plugin = configCenter({ address: server.address, onError: error => errors.emit('report', error) })
  const provider = await ctx.plugin(plugin).await()
  return { ctx, plugin, provider, opened, closed, errors, stop, changes }
}

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-websocket-config-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'echo.ws.mjs'), `
    export default () => ({ onMessage(connection, message) { return connection.send(message) } })
  `)
  return directory
}

/** @param {number} port @param {string} path */
async function connect(port, path) {
  const client = new WebSocket(`ws://${host}:${port}${path}`)
  client.on('error', () => {})
  try {
    await once(client, 'open', { signal: AbortSignal.timeout(1_000) })
    return client
  } catch (error) {
    client.terminate()
    throw error
  }
}

/** @param {WebSocket} client @param {string} data */
async function echo(client, data) {
  const received = once(client, 'message', { signal: AbortSignal.timeout(1_000) })
  client.send(data)
  assert.equal(String((await received)[0]), data)
}

/** @param {import('node:test').TestContext} t */
async function reservePort(t) {
  const server = createServer().listen(0, host)
  t.after(() => new Promise(resolve => server.close(() => resolve(undefined))))
  await once(server, 'listening', { signal: t.signal })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { port: address.port, server }
}

test('switches merged routes and transport on the same standalone listener', { timeout: 6_000 }, async t => {
  const directory = await fixture(t)
  const { ctx, changes, errors, stop, closed } = await configure(t, {
    plugin: { routes: { directory: 'remote-path-unused', prefix: '/before' }, maxPayload: 32 },
    listener: { host, port: 0 },
  })
  const listening = t.mock.method(Server.prototype, 'listen')
  await ctx.plugin(websocketFromConfig(pluginConfig), { routes: { directory }, closeTimeoutMs: 250 }).await()
  await ctx.plugin(websocketListenerFromConfig(listenerConfig), { shutdownTimeoutMs: 250 }).await()
  const address = ctx.websocket.address()
  assert.ok(address)
  const before = await connect(address.port, '/before/echo')
  t.after(() => { before.terminate() })
  await echo(before, 'initial')
  const invalid = once(errors, 'report', { signal: t.signal })
  changes.emit('plugin', { routes: { prefix: '/invalid?' }, maxPayload: 32 })
  assert.match(String((await invalid)[0]), /Invalid file route prefix/)
  await echo(before, 'still working')
  const retired = once(before, 'close', { signal: t.signal })
  changes.emit('plugin', { routes: { prefix: '/after' }, maxPayload: 8 })
  assert.equal((await retired)[0], 1001)
  assert.equal(ctx.websocket.address()?.port, address.port)
  assert.equal(listening.mock.callCount(), 1)
  const after = await connect(address.port, '/after/echo')
  t.after(() => { after.terminate() })
  await echo(after, 'next')
  const overloaded = once(after, 'close', { signal: t.signal })
  after.send('larger than eight bytes')
  assert.equal((await overloaded)[0], 1009)

  const active = await connect(address.port, '/after/echo')
  t.after(() => { active.terminate() })
  const socketClosed = once(active, 'close', { signal: t.signal })
  const watched = ['plugin', 'listener'].map(section => once(closed, section, { signal: t.signal }))
  await stop()
  assert.equal((await socketClosed)[0], 1001)
  await Promise.all(watched)
  await assert.rejects(connect(address.port, '/after/echo'), { code: 'ECONNREFUSED' })
})

test('keeps the old standalone listener when a replacement address fails to bind', { timeout: 6_000 }, async t => {
  const directory = await fixture(t)
  const blocked = await reservePort(t)
  const replacement = await reservePort(t)
  await new Promise(resolve => replacement.server.close(() => resolve(undefined)))
  const { ctx, changes, errors, stop } = await configure(t, {
    listener: { host, port: 0 },
  })
  await ctx.plugin(websocket, { routes: { directory, prefix: '/ws' } }).await()
  await ctx.plugin(websocketListenerFromConfig(listenerConfig), { shutdownTimeoutMs: 250 }).await()
  const address = ctx.websocket.address()
  assert.ok(address)
  const active = await connect(address.port, '/ws/echo')
  t.after(() => { active.terminate() })
  const reported = once(errors, 'report', { signal: t.signal })
  changes.emit('listener', { host, port: blocked.port })
  assert.match(String((await reported)[0]), /EADDRINUSE/)
  assert.equal(ctx.websocket.address()?.port, address.port)
  await echo(active, 'old listener survives')

  const closed = once(active, 'close', { signal: t.signal })
  changes.emit('listener', { host, port: replacement.port })
  assert.equal((await closed)[0], 1001)
  assert.equal(ctx.websocket.address()?.port, replacement.port)
  const switched = await connect(replacement.port, '/ws/echo')
  t.after(() => { switched.terminate() })
  await echo(switched, 'new listener ready')
  await stop()
  await assert.rejects(connect(replacement.port, '/ws/echo'), { code: 'ECONNREFUSED' })
})

test('keeps the standalone listener when configuration pins its assigned port', { timeout: 6_000 }, async t => {
  const directory = await fixture(t)
  const { ctx, changes, errors } = await configure(t, { listener: { host, port: 0 } })
  await ctx.plugin(websocket, { routes: { directory, prefix: '/ws' } }).await()
  await ctx.plugin(websocketListenerFromConfig(listenerConfig)).await()
  const address = ctx.websocket.address()
  assert.ok(address)
  const active = await connect(address.port, '/ws/echo')
  t.after(() => { active.terminate() })
  const listening = t.mock.method(Server.prototype, 'listen')

  const report = once(errors, 'report', { signal: AbortSignal.timeout(150) })
  changes.emit('listener', { host, port: address.port, shutdownTimeoutMs: 250 })
  await assert.rejects(report.then(([error]) => assert.fail(String(error))), { name: 'AbortError' })
  assert.equal(listening.mock.callCount(), 0)
  assert.deepEqual(ctx.websocket.address(), address)
  await echo(active, 'same listener')
})

test('updates the config-backed service behind a fixed HTTP listener', { timeout: 6_000 }, async t => {
  const directory = await fixture(t)
  const { ctx, changes, stop } = await configure(t, { plugin: { routes: { prefix: '/before' } } })
  await ctx.plugin(websocketFromConfig(pluginConfig), { routes: { directory }, closeTimeoutMs: 250 }).await()
  await ctx.plugin(http).await()
  await ctx.plugin(websocketHttp).await()
  await ctx.plugin(httpListener, { host, port: 0 }).await()
  const address = ctx.http.address()
  assert.ok(address)
  const before = await connect(address.port, '/before/echo')
  t.after(() => { before.terminate() })
  const retired = once(before, 'close', { signal: t.signal })
  changes.emit('plugin', { routes: { prefix: '/after' } })
  assert.equal((await retired)[0], 1001)
  assert.equal(ctx.http.address()?.port, address.port)
  const after = await connect(address.port, '/after/echo')
  t.after(() => { after.terminate() })
  await echo(after, 'same HTTP listener')
  await stop()
})

test('a pending replacement does not block the next WebSocket configuration on shared HTTP', { timeout: 6_000 }, async t => {
  const directory = await fixture(t)
  const { ctx, changes, errors } = await configure(t, { plugin: { routes: { prefix: '/before' } } })
  await ctx.plugin(websocketFromConfig(pluginConfig), { routes: { directory }, switchTimeoutMs: 500 }).await()
  await ctx.plugin(http).await()
  ctx.http.route('GET', '/ready', request => { request.body = 'ready' })
  await ctx.plugin(websocketHttp).await()
  await ctx.plugin(httpListener, { host, port: 0, shutdownTimeoutMs: 250 }).await()
  const address = ctx.http.address()
  assert.ok(address)
  const before = await connect(address.port, '/before/echo')
  t.after(() => before.terminate())

  const controller = new EventEmitter()
  ctx.on('internal/plugin', fiber => {
    if (Object.hasOwn(fiber.inject, 'missingWebSocketService')) controller.emit('waiting')
  })
  const signal = AbortSignal.timeout(1_500)
  const waiting = once(controller, 'waiting', { signal })
  changes.emit('plugin', { routes: { prefix: '/blocked', inject: ['missingWebSocketService'] } })
  await waiting
  await echo(before, 'existing route during the attempted change')

  const failed = once(errors, 'report', { signal })
  const retired = once(before, 'close', { signal })
  void retired.catch(() => {})
  changes.emit('plugin', { routes: { prefix: '/latest' } })
  assert.match(String((await failed)[0]), /WebSocket route update timed out/)
  assert.equal((await retired)[0], 1001)
  const after = await connect(address.port, '/latest/echo')
  t.after(() => after.terminate())
  await echo(after, 'latest route activated')
  await assert.rejects(connect(address.port, '/blocked/echo'), /404/)
  const response = await fetch(`http://${host}:${address.port}/ready`, { signal })
  assert.equal(await response.text(), 'ready')
  assert.deepEqual(ctx.http.address(), address)
})

test('keeps manually registered routes on a fixed listener until their owner retires', { timeout: 7_000 }, async t => {
  const directory = await fixture(t)
  const { ctx, changes, errors } = await configure(t, { plugin: { routes: { prefix: '/before' } } })
  await ctx.plugin(websocketFromConfig(pluginConfig), { routes: { directory }, closeTimeoutMs: 250 }).await()
  const route = await ctx.plugin({
    inject: ['websocket'],
    apply(child) {
      child.websocket.proxy({ match: ({ pathname }) => pathname === '/blocked', resolve: () => ({ status: 403 }) })
      child.websocket.route('/manual/echo', { onMessage: (socket, message) => socket.send(message) })
    },
  }).await()
  await ctx.plugin(websocketListener, { host, port: 0, shutdownTimeoutMs: 250 }).await()
  const address = ctx.websocket.address()
  assert.ok(address)
  const current = await connect(address.port, '/manual/echo')
  t.after(() => current.terminate())

  const conflict = once(errors, 'report', { signal: t.signal })
  changes.emit('plugin', { routes: { prefix: '/manual' } })
  assert.match(String((await conflict)[0]), /already registered/)
  await echo(current, 'same manual route after the candidate conflict')

  const retired = once(current, 'close', { signal: t.signal })
  changes.emit('plugin', { routes: { prefix: '/after' } })
  assert.equal((await retired)[0], 1001)
  assert.deepEqual(ctx.websocket.address(), address)
  const manual = await connect(address.port, '/manual/echo')
  const loaded = await connect(address.port, '/after/echo')
  t.after(() => { manual.terminate(); loaded.terminate() })
  await echo(manual, 'manual route through the new native generation')
  await assert.rejects(connect(address.port, '/blocked'), /403/)
  const closed = once(manual, 'close', { signal: t.signal })
  await route.dispose()
  assert.equal((await closed)[0], 1001)
  await assert.rejects(connect(address.port, '/manual/echo'), /404/)
  await assert.rejects(connect(address.port, '/blocked'), /404/)
  await echo(loaded, 'directory route still active')
})

test('mounts a configured listener from another installation with a native service', { timeout: 6_000 }, async t => {
  const { ctx } = await configure(t, { listener: { host, port: 0 } })
  const copy = await copyInstallation(t, new URL('../', import.meta.url))
  /** @type {typeof import('@ainess/websocket/config-center')} */
  const installed = await import(new URL('config-center.js', copy).href)
  await ctx.plugin(websocket).await()
  ctx.websocket.route('/echo', { onMessage: (socket, message) => socket.send(message) })
  await ctx.plugin(installed.websocketListenerFromConfig(listenerConfig)).await()
  const address = ctx.websocket.address()
  assert.ok(address)
  const client = await connect(address.port, '/echo')
  t.after(() => client.terminate())
  await echo(client, 'same-version installation')
})

test('reactivates a configured service when configuration was withdrawn during native startup', { timeout: 6_000 }, async t => {
  const directory = await fixture(t)
  const { ctx, plugin, provider, opened, closed } = await configure(t, {
    plugin: { routes: { prefix: '/ws' } },
  })
  const watching = once(opened, 'plugin', { signal: t.signal })
  const service = ctx.plugin(websocketFromConfig(pluginConfig), {
    routes: { directory, inject: ['configuredRouteDependency'] },
  })
  await watching

  const released = once(closed, 'plugin', { signal: t.signal })
  await provider.dispose()
  await released
  assert.equal(ctx.get('websocket'), undefined)

  ctx.provide('configuredRouteDependency', true)
  await ctx.plugin(plugin).await()
  await service.await()
  await ctx.plugin(websocketListener, { host, port: 0 }).await()
  const address = ctx.websocket.address()
  assert.ok(address)
  const client = await connect(address.port, '/ws/echo')
  t.after(() => client.terminate())
  await echo(client, 'reactivated')
})

test('replays live proxies in order, skips removals during staging and retires only published tunnels', {
  timeout: 8000,
}, async t => {
  const directory = await fixture(t)
  const { ctx, changes, errors } = await configure(t, {
    plugin: { routes: { prefix: '/before' } }, listener: { host, port: 0 },
  })
  const upstream = new Context()
  t.after(() => upstream.fiber.dispose())
  await upstream.plugin(websocket).await()
  upstream.websocket.route('/relay', { onMessage: (peer, data) => peer.send(data) })
  await upstream.plugin(websocketListener, { host, port: 0 }).await()
  const target = upstream.websocket.address()
  assert.ok(target)
  await ctx.plugin(websocketFromConfig(pluginConfig), { routes: { directory }, closeTimeoutMs: 250 }).await()
  await ctx.plugin(websocketListenerFromConfig(listenerConfig), { shutdownTimeoutMs: 250 }).await()
  await ctx.plugin(http).await()
  await ctx.plugin(websocketHttp).await()
  await ctx.plugin(httpListener, { host, port: 0 }).await()
  const address = ctx.websocket.address()
  const mounted = ctx.http.address()
  assert.ok(address && mounted)
  const calls = /** @type {string[]} */ ([])
  const remove = ctx.websocket.proxy({
    match: ({ pathname }) => pathname === '/withdrawn',
    resolve: () => ({ status: 410 }),
  })
  const first = ctx.websocket.proxy({
    match({ pathname }) { calls.push('first'); return pathname === '/relay' },
    resolve: () => ({ target: { protocol: 'ws:', hostname: host, port: target.port } }),
  })
  ctx.websocket.proxy({
    match() { calls.push('last'); return true },
    resolve: () => ({ status: 403 }),
  })
  ctx.websocket.route('/conflict/echo', {})
  const active = await connect(address.port, '/relay')
  t.after(() => active.terminate())
  await assert.rejects(connect(mounted.port, '/withdrawn'), /410/)
  assert.deepEqual(calls.splice(0), ['first'])
  const failed = once(errors, 'report', { signal: t.signal })
  changes.emit('plugin', { routes: { prefix: '/conflict' } })
  assert.match(String((await failed)[0]), /already registered/)
  await echo(active, 'candidate was rolled back')
  const blocker = new EventEmitter()
  ctx.on('internal/plugin', fiber => {
    if (Object.hasOwn(fiber.inject, 'proxyDependency')) blocker.emit('staged')
  })
  const staged = once(blocker, 'staged', { signal: t.signal })
  changes.emit('plugin', { routes: { prefix: '/after', inject: ['proxyDependency'] } })
  await staged
  await Promise.all([remove(), remove()])
  await echo(active, 'serving until published')
  const retired = once(active, 'close', { signal: t.signal })
  ctx.provide('proxyDependency', true)
  await retired
  assert.deepEqual(ctx.websocket.address(), address)
  const directoryRoute = await connect(mounted.port, '/after/echo')
  t.after(() => directoryRoute.terminate())
  await echo(directoryRoute, 'local directory route')
  assert.deepEqual(calls, [])
  await assert.rejects(connect(address.port, '/withdrawn'), /403/)
  const next = await connect(address.port, '/relay')
  const shared = await connect(mounted.port, '/relay')
  t.after(() => { next.terminate(); shared.terminate() })
  assert.deepEqual(calls.splice(0), ['first', 'last', 'first', 'first'])
  const blocked = await reservePort(t)
  const error = once(errors, 'report', { signal: t.signal })
  changes.emit('listener', { host, port: blocked.port })
  assert.match(String((await error)[0]), /EADDRINUSE/)
  await echo(next, 'listener survived')
  const replacement = await reservePort(t)
  await new Promise(resolve => replacement.server.close(resolve))
  const ended = once(next, 'close', { signal: t.signal })
  changes.emit('listener', { host, port: replacement.port })
  await ended
  await echo(shared, 'mounted tunnel survived')
  const switched = await connect(replacement.port, '/relay')
  t.after(() => switched.terminate())
  await echo(switched, 'new port')
  const closing = [switched, shared].map(peer => once(peer, 'close', { signal: t.signal }))
  await first()
  await Promise.all(closing)
  await assert.rejects(connect(mounted.port, '/relay'), /403/)
})
