import assert from 'node:assert/strict'
import { get } from 'node:http'
import test from 'node:test'
import { http, httpListener } from '@ainess/http'
import { Context } from '@deepseek-ai/cordis'

const host = '127.0.0.1'

/** @template T */
function deferred() {
  /** @type {(value: T) => void} */
  let resolve = () => {}
  /** @type {(reason: unknown) => void} */
  let reject = () => {}
  /** @type {Promise<T>} */
  const promise = new Promise((complete, fail) => {
    resolve = complete
    reject = fail
  })
  return { promise, resolve, reject }
}

/** @param {string} origin */
function upgradeStatus(origin) {
  return new Promise((resolve, reject) => {
    const request = get(origin, {
      headers: { connection: 'Upgrade', upgrade: 'websocket' },
      signal: AbortSignal.timeout(1_000),
    }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    request.once('error', reject)
  })
}

test('binds once during preparation and gates HTTP and Upgrade until it is ready', { timeout: 5_000 }, async t => {
  const app = new Context()
  const finish = deferred()
  t.after(async () => {
    finish.resolve(undefined)
    await app.fiber.dispose()
  })
  await app.plugin(http).await()
  const runUpgrade = t.mock.fn(() => false)
  app.http.registerUpgrade(runUpgrade)
  /** @type {ReturnType<typeof deferred<import('node:net').AddressInfo>>} */
  const bound = deferred()
  const handle = t.mock.fn((/** @type {import('node:http').IncomingMessage} */ _request,
    /** @type {import('node:http').ServerResponse} */ response) => { response.end('ready') })
  const listener = app.plugin(httpListener, {
    host, port: 0,
    async prepare(_server, _handle, _signal, bind) {
      assert.ok(bind)
      const [address, sameAddress] = await Promise.all([bind(), bind()])
      assert.deepEqual(sameAddress, address)
      bound.resolve(address)
      await finish.promise
      return { handle }
    },
  })
  const started = listener.await()
  const { port } = await Promise.race([bound.promise, started.then(() => assert.fail('Listener became ready too soon'))])
  assert.equal(app.http.address(), null)
  const origin = `http://${host}:${port}`
  const pending = await fetch(origin, { signal: AbortSignal.timeout(1_000) })
  assert.equal(pending.status, 503)
  await pending.text()
  assert.equal(await upgradeStatus(origin), 503)
  assert.equal(handle.mock.callCount(), 0)
  assert.equal(runUpgrade.mock.callCount(), 0)

  finish.resolve(undefined)
  await started
  assert.equal(app.http.address()?.port, port)
  assert.equal(await (await fetch(origin, { signal: AbortSignal.timeout(1_000) })).text(), 'ready')
  assert.equal(await upgradeStatus(origin), 404)
  assert.equal(runUpgrade.mock.callCount(), 1)
})

for (const failure of ['rejects', 'is cancelled']) {
  test(`releases an early bound port when preparation ${failure}`, { timeout: 5_000 }, async t => {
    const app = new Context()
    const finish = deferred()
    t.after(async () => {
      finish.resolve(undefined)
      await app.fiber.dispose()
    })
    await app.plugin(http).await()
    /** @type {ReturnType<typeof deferred<import('node:net').AddressInfo>>} */
    const bound = deferred()
    const cleaned = deferred()
    const listener = app.plugin(httpListener, {
      host, port: 0,
      async prepare(_server, handle, _signal, bind) {
        assert.ok(bind)
        bound.resolve(await bind())
        await finish.promise
        return { handle, dispose: () => cleaned.resolve(undefined) }
      },
    })
    const started = listener.await()
    const { port } = await Promise.race([bound.promise, started.then(() => assert.fail('Listener became ready too soon'))])
    if (failure === 'rejects') {
      finish.reject(new Error('adapter startup failed'))
      await assert.rejects(started, { message: 'adapter startup failed' })
    } else {
      await listener.dispose()
      await started
    }
    await app.plugin(httpListener, { host, port }).await()
    assert.equal(app.http.address()?.port, port)
    if (failure === 'is cancelled') {
      finish.resolve(undefined)
      await cleaned.promise
    }
  })
}

test('cancellation before binding leaves the server closed', { timeout: 5_000 }, async t => {
  const app = new Context()
  const finish = deferred()
  t.after(async () => {
    finish.resolve(undefined)
    await app.fiber.dispose()
  })
  await app.plugin(http).await()
  /** @type {ReturnType<typeof deferred<Parameters<import('@ainess/http').HttpPrepare>>>} */
  const preparing = deferred()
  const cleaned = deferred()
  const listener = app.plugin(httpListener, {
    host, port: 0,
    async prepare(...args) {
      preparing.resolve(args)
      await finish.promise
      return { handle: args[1], dispose: () => cleaned.resolve(undefined) }
    },
  })
  const started = listener.await()
  const [server, , signal, bind] = await Promise.race([
    preparing.promise, started.then(() => assert.fail('Listener became ready before calling bind')),
  ])
  assert.ok(bind)
  assert.ok(signal)
  await listener.dispose()
  await started
  assert.equal(signal.aborted, true)
  await assert.rejects(bind(), error => error === signal.reason)
  assert.equal(server.address(), null)
  finish.resolve(undefined)
  await cleaned.promise
})
