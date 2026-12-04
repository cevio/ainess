import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { http, httpListener } from '@ainess/http'
import { getHttpRequestSignal } from '@ainess/http/request-signal'
import { Context } from '@deepseek-ai/cordis'

const host = '127.0.0.1'

test('reports independent adapter request failures and treats the request cancel cause as disconnect', {
  timeout: 5_000,
}, async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const reported = t.mock.method(app.logger, 'error', () => {})
  const failure = new Error('adapter request operation failed independently')
  const listener = await app.plugin(httpListener, {
    host, port: 0,
    prepare() {
      return {
        async handle(request, response) {
          const signal = getHttpRequestSignal()
          assert.ok(signal)
          response.write('first')
          try {
            await delay(10_000, undefined, { signal })
          } catch (error) {
            assert.ok(signal.aborted)
            if (request.url === '/failure') throw failure
            throw error
          }
        },
      }
    },
  }).await()
  const address = app.http.address()
  assert.ok(address)
  for (const path of ['/cancel', '/failure']) {
    const controller = new AbortController()
    t.after(() => controller.abort())
    /** @type {Response} */
    const response = await fetch(`http://${host}:${address.port}${path}`, { signal: controller.signal })
    assert.equal(new TextDecoder().decode((await response.body?.getReader().read())?.value), 'first')
    controller.abort()
  }
  await listener.dispose()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(reported.mock.calls.map(call => call.arguments), [[failure]])
})

test('reports an adapter error even when the adapter retires its listener', async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const reported = t.mock.method(app.logger, 'error', () => {})
  const failure = new Error('Adapter setup failed')
  /** @type {Promise<void> | undefined} */
  let stopping
  const listener = app.plugin(httpListener, {
    host, port: 0,
    prepare() {
      return {
        /** @returns {never} */
        get handle() {
          stopping = listener.dispose()
          throw failure
        },
      }
    },
  })
  await listener.await()
  await stopping
  assert.deepEqual(reported.mock.calls.map(call => call.arguments), [[failure]])
})

for (const field of ['handle', 'onRouteMiss', 'onUpgrade', 'dispose']) {
  test(`rejects an invalid prepared HTTP ${field} and releases the listener`, { timeout: 5_000 }, async t => {
    const app = new Context()
    t.after(() => app.fiber.dispose())
    await app.plugin(http).await()
    let port = 0
    const disposed = t.mock.fn()
    const listener = app.plugin(httpListener, {
      host, port: 0,
      async prepare(server, handle, _signal, bind) {
        assert.ok(bind)
        port = (await bind()).port
        const adapter = {
          handle,
          /** @returns {void} */
          dispose() {
            assert.equal(this, adapter)
            assert.equal(server.address(), null)
            disposed()
          },
          [field]: null,
        }
        return /** @type {import('@ainess/http').PreparedHttp} */ (/** @type {unknown} */ (adapter))
      },
    })
    await assert.rejects(listener.await(), {
      name: 'TypeError', message: new RegExp(`Prepared HTTP adapter.*${field}`),
    })
    const expectedDisposals = field === 'dispose' ? 0 : 1
    assert.equal(disposed.mock.callCount(), expectedDisposals)
    assert.ok(port > 0)
    assert.equal(app.http.address(), null)
    await listener.dispose()
    assert.equal(disposed.mock.callCount(), expectedDisposals)
    await app.plugin(httpListener, { host, port }).await()
    assert.equal(app.http.address()?.port, port)
  })
}

test('normalizes prepared HTTP callbacks once and preserves their receiver', { timeout: 5_000 }, async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const handlerRead = t.mock.fn()
  const routeMissRead = t.mock.fn()
  const disposer = t.mock.fn()
  const listener = await app.plugin(httpListener, {
    host, port: 0,
    prepare(_server, handleHttp) {
      const adapter = {
        message: 'adapter',
        get handle() {
          handlerRead()
          return this.respond
        },
        get onRouteMiss() {
          routeMissRead()
          return this.miss
        },
        /** @type {import('@ainess/http').HttpHandler} */
        respond(request, response) {
          if (request.url === '/adapter') response.end(this.message)
          else return handleHttp(request, response)
        },
        /** @type {import('@ainess/http').HttpHandler} */
        miss(_request, response) {
          response.end(this.message + ' miss')
        },
        dispose() {
          assert.equal(this, adapter)
          disposer()
        },
      }
      for (const method of [adapter.respond, adapter.miss, adapter.dispose]) {
        Object.defineProperties(method, {
          bind: { value: undefined },
          length: { get() { throw new Error('Unused callback length') } },
          name: { get() { throw new Error('Unused callback name') } },
        })
      }
      return adapter
    },
  }).await()
  const address = app.http.address()
  assert.ok(address)
  for (const [path, expected] of [['/adapter', 'adapter'], ['/first', 'adapter miss'], ['/second', 'adapter miss']]) {
    /** @type {Response} */
    const response = await fetch(`http://${host}:${address.port}${path}`, { signal: AbortSignal.timeout(1_000) })
    assert.equal(response.status, 200)
    assert.equal(await response.text(), expected)
  }
  await listener.dispose()
  assert.equal(handlerRead.mock.callCount(), 1)
  assert.equal(routeMissRead.mock.callCount(), 1)
  assert.equal(disposer.mock.callCount(), 1)
})
