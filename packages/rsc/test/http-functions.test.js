import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { http, httpListener } from '@ainess/http'
import { RscFunctionError } from '@ainess/rsc'
import { createRscFunctionHandler } from '@ainess/rsc/http'
import { createRscBrowserDecoder, createRscHttpFunctionTransport } from '@ainess/rsc/flight/browser'

const reference = 'catalog/first/save'
const encoder = new TextEncoder()

/** @param {string} flight */
function flightStream(flight) {
  return new ReadableStream({ start(controller) {
    controller.enqueue(encoder.encode(flight))
    controller.close()
  } })
}

function gate() {
  let release = () => {}
  const wait = new Promise(resolve => { release = () => resolve(undefined) })
  return { wait, release }
}

/** @param {import('node:test').TestContext} t @param {import('@ainess/http').HttpRouteMiddleware} handler */
async function serve(t, handler) {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  app.http.route('POST', '/actions', handler)
  app.http.route('GET', '/actions', handler)
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  return `http://127.0.0.1:${address.port}/actions`
}

test('HTTP invokes an authorized function with a native React multipart body and streams its result', { timeout: 5_000 },
  async (t) => {
    const late = gate()
    const closed = gate()
    t.after(late.release)
    const url = await serve(t, createRscFunctionHandler({
      async invoke({ target, body, contentType, context }) {
        assert.deepEqual(target, { moduleId: 'catalog', buildId: 'first', functionId: 'save' })
        assert.deepEqual(context, { user: 'account-42' })
        assert.match(contentType, /^multipart\/form-data; boundary=/)
        const bytes = []
        for await (const chunk of body) bytes.push(chunk)
        const fields = await new Response(Buffer.concat(bytes), { headers: { 'Content-Type': contentType } }).formData()
        assert.ok([...fields.values()].some(field => field instanceof Blob && field.size === 3))
        return {
          flight: (async function* () {
            yield encoder.encode('0:{"name":"saved","late":"$@1"}\n')
            await late.wait
            yield encoder.encode('1:"later"\n')
          })(),
          async close() { closed.release() },
        }
      },
    }, {
      async authorize(request, target) {
        assert.equal(request.req.readableDidRead, false)
        assert.equal(target.functionId, 'save')
        if (request.get('X-App-Authorization') !== 'token') return request.throw(403)
        return { user: 'account-42' }
      },
    }))
    const fetchAction = createRscHttpFunctionTransport(url, { headers: { 'X-App-Authorization': 'token' } })
    const decode = createRscBrowserDecoder(() => ({}), { functions: { request: fetchAction } })
    const action = /** @type {(file: Blob) => Promise<{ name: string; late: PromiseLike<string> }>} */ (
      /** @type {unknown} */ (await decode(flightStream(`1:{"id":"${reference}","bound":null}\n0:"$h1"\n`)))
    )
    const result = await action(new Blob([Uint8Array.of(0, 255, 8)]))
    assert.equal(result.name, 'saved')
    let resolved = false
    const done = Promise.resolve(result.late).then(value => {
      resolved = true
      return value
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(resolved, false)
    late.release()
    assert.equal(await done, 'later')
    await closed.wait
  })

test('HTTP enforces method, authorization, request format, and size without calling unauthorized actions', async (t) => {
  let invoked = 0
  let consumed = 0
  const url = await serve(t, createRscFunctionHandler({
    async invoke({ body }) {
      invoked++
      for await (const bytes of body) consumed += bytes.byteLength
      return { flight: (async function* () { yield encoder.encode('0:"ok"\n') })(), async close() {} }
    },
  }, {
    maxRequestBytes: 8,
    authorize(request) {
      assert.equal(request.req.readableDidRead, false)
      if (request.get('X-App-Authorization') !== 'token') request.throw(403)
    },
  }))
  const headers = { 'X-Ainess-Rsc-Function': reference, 'X-App-Authorization': 'token' }
  const forbidden = await fetch(url, {
    method: 'POST', headers: { 'X-Ainess-Rsc-Function': reference }, body: '123456789',
  })
  assert.equal(forbidden.status, 403)
  assert.equal((await fetch(url, { headers })).status, 405)
  assert.equal((await fetch(url, { method: 'POST', body: '[]' })).status, 400)
  assert.equal((await fetch(url, { method: 'POST', headers, body: '123456789' })).status, 413)
  assert.equal((await fetch(url, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '[]',
  })).status, 415)
  assert.equal(invoked, 0)

  const streamed = /** @type {RequestInit & {duplex: 'half'}} */ ({
    method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' },
    body: flightStream('123456789'), duplex: 'half',
  })
  assert.equal((await fetch(url, streamed)).status, 413)
  assert.equal(consumed, 0)
  const handled = await fetch(url, { method: 'POST', headers, body: '[]' })
  assert.equal(handled.headers.get('cache-control'), 'no-store')
  assert.equal(await handled.text(), '0:"ok"\n')
})

for (const stage of ['authorization', 'opening', 'first read']) {
  test('HTTP reports a function ' + stage + ' failure during cancellation', async t => {
    const owner = new AbortController()
    /** @returns {never} */
    function fail() {
      owner.abort(new Error('function cancelled'))
      throw new Error('function ' + stage + ' failed')
    }
    const url = await serve(t, createRscFunctionHandler({
      invoke() {
        if (stage === 'opening') fail()
        return Promise.resolve({
          flight: { [Symbol.asyncIterator]() { return { next: fail } } },
          async close() {},
        })
      },
    }, {
      authorize() { if (stage === 'authorization') fail() },
      signal: owner.signal,
    }))
    const response = await fetch(url, { method: 'POST', headers: { 'X-Ainess-Rsc-Function': reference }, body: '[]' })
    assert.equal(response.status, 500)
    await response.text()
  })
}

test('a canceled browser function does not send partial React arguments', async () => {
  const lifetime = new AbortController()
  let requests = 0
  const decode = createRscBrowserDecoder(() => ({}), { functions: {
    signal: lifetime.signal,
    async request() {
      requests++
      return flightStream('0:"unexpected"\n')
    },
  } })
  const action = /** @type {(value: Promise<unknown>) => Promise<unknown>} */ (
    /** @type {unknown} */ (await decode(flightStream(`1:{"id":"${reference}","bound":null}\n0:"$h1"\n`)))
  )
  const result = action(new Promise(() => {}))
  lifetime.abort(new Error('user canceled'))
  await assert.rejects(result, /user canceled/)
  assert.equal(requests, 0)
})

test('a browser cancel releases an action response that arrives afterward', async () => {
  const lifetime = new AbortController()
  const sent = gate()
  const allowResponse = gate()
  const canceled = gate()
  const decode = createRscBrowserDecoder(() => ({}), { functions: {
    signal: lifetime.signal,
    async request() {
      sent.release()
      await allowResponse.wait
      return new ReadableStream({
        start(controller) { controller.enqueue(encoder.encode('0:"late"\n')) },
        cancel() { canceled.release() },
      })
    },
  } })
  const action = /** @type {() => Promise<unknown>} */ (
    /** @type {unknown} */ (await decode(flightStream(`1:{"id":"${reference}","bound":null}\n0:"$h1"\n`)))
  )
  const result = assert.rejects(action(), /user canceled/)
  await sent.wait
  lifetime.abort(new Error('user canceled'))
  allowResponse.release()
  await result
  await canceled.wait
})

test('the HTTP action transport stops waiting and cancels a response that arrives after abort', {
  timeout: 2_000,
}, async () => {
  const caller = new AbortController()
  const reason = new Error('action cancelled before its response')
  const release = gate()
  const cancelled = gate()
  /** @type {unknown} */ let bodyReason
  const request = createRscHttpFunctionTransport('/actions', { async fetch() {
    await release.wait
    const body = new ReadableStream({ cancel(error) { bodyReason = error; cancelled.release() } })
    return new Response(body, { headers: { 'Content-Type': 'text/x-component' } })
  } })
  const result = request({ reference, body: '[]', signal: caller.signal })
  caller.abort(reason)
  await assert.rejects(result, error => error === reason)
  release.release()
  await cancelled.wait
  assert.equal(bodyReason, reason)

  const failure = new Error('custom fetch failed')
  const broken = createRscHttpFunctionTransport('/actions', { async fetch() { throw failure } })
  await assert.rejects(broken({ reference, body: '[]' }), error => error === failure)
})

test('HTTP maps the first stream status and closes a pending stream when the caller disconnects', { timeout: 2_000 },
  async (t) => {
    const started = gate()
    const closed = gate()
    const returned = gate()
    t.after(closed.release)
    let pendingCloses = 0
    let failedCloses = 0
    const url = await serve(t, createRscFunctionHandler({
      async invoke({ target }) {
        const flight = (async function* () {
          yield new Uint8Array()
          if (target.functionId === 'missing') throw new RscFunctionError('FUNCTION_NOT_FOUND', 'Worker detail')
          if (target.functionId !== 'save') throw new RscFunctionError('INVALID_ARGUMENTS', 'Worker detail')
          try {
            started.release()
            await closed.wait
            yield encoder.encode('0:"unreachable"\n')
          } finally {
            returned.release()
          }
        })()
        return {
          flight,
          close() {
            if (target.functionId === 'save') {
              pendingCloses++
              closed.release()
              return flight.return().then(() => {})
            }
            failedCloses++
            if (target.functionId === 'invalid-sync') throw new Error('HTTP cleanup threw')
            if (target.functionId === 'invalid') return Promise.reject(new Error('HTTP cleanup rejected'))
            return Promise.resolve()
          },
        }
      },
    }, { authorize() {} }))
    for (const [id, status, text] of [
      ['missing', 404, 'RSC function not found'], ['invalid', 400, 'Invalid RSC function arguments'],
      ['invalid-sync', 400, 'Invalid RSC function arguments'],
    ]) {
      const response = await fetch(url, {
        method: 'POST', headers: { 'X-Ainess-Rsc-Function': `catalog/first/${id}` }, body: '[]',
      })
      assert.equal(response.status, status)
      assert.equal(await response.text(), text)
    }
    assert.equal(failedCloses, 3)
    const lifetime = new AbortController()
    t.after(() => lifetime.abort())
    const pending = fetch(url, {
      method: 'POST', headers: { 'X-Ainess-Rsc-Function': reference }, body: '[]', signal: lifetime.signal,
    })
    const failed = assert.rejects(pending, { name: 'AbortError' })
    await started.wait
    lifetime.abort()
    await failed
    await returned.wait
    assert.equal(pendingCloses, 1)
  })

test('HTTP keeps the successful status for an empty Flight and after sending its first byte', { timeout: 5_000 },
  async (t) => {
    const late = gate()
    t.after(late.release)
    const url = await serve(t, createRscFunctionHandler({
      async invoke({ target }) {
        return {
          flight: (async function* () {
            if (target.functionId === 'empty') {
              yield new Uint8Array()
              return
            }
            yield encoder.encode('0:"already sent"\n')
            await late.wait
            throw new RscFunctionError('INVALID_ARGUMENTS', 'Late failure')
          })(),
          async close() {},
        }
      },
    }, { authorize() {} }))
    const empty = await fetch(url, {
      method: 'POST', headers: { 'X-Ainess-Rsc-Function': 'catalog/first/empty' }, body: '[]',
    })
    assert.equal(empty.status, 200)
    assert.match(empty.headers.get('Content-Type') ?? '', /^text\/x-component(?:;|$)/)
    assert.equal(empty.headers.get('Cache-Control'), 'no-store')
    assert.equal(await empty.text(), '')

    const opened = await fetch(url, { method: 'POST', headers: { 'X-Ainess-Rsc-Function': reference }, body: '[]' })
    assert.equal(opened.status, 200)
    assert.ok(opened.body)
    const reader = opened.body.getReader()
    try {
      assert.deepEqual((await reader.read()).value, encoder.encode('0:"already sent"\n'))
      late.release()
      await assert.rejects(reader.read())
    } finally {
      reader.releaseLock()
    }
  })
