import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import test from 'node:test'
import { http, httpListener } from '@ainess/http'
import { bindHttpResponseSignal, getHttpRequestSignal } from '@ainess/http/request-signal'
import { Context } from '@deepseek-ai/cordis'

test('disconnecting one Koa request aborts its signal while a concurrent request completes', {
  timeout: 5_000,
}, async (t) => {
  assert.equal(getHttpRequestSignal(), undefined)
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  /** @type {AbortSignal | undefined} */
  let slowSignal
  /** @type {AbortSignal | undefined} */
  let fastSignal
  app.http.route('GET', '/slow', async (request) => {
    const signal = getHttpRequestSignal()
    await Promise.resolve()
    assert.equal(getHttpRequestSignal(), signal)
    slowSignal = signal
    request.status = 200
    request.respond = false
    request.res.write('started')
  })
  app.http.route('GET', '/fast', (request) => {
    fastSignal = getHttpRequestSignal()
    request.body = 'finished'
  })
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`
  const client = new AbortController()

  try {
    const slow = await fetch(`${origin}/slow`, { signal: client.signal })
    assert.equal(slow.status, 200)
    assert.ok(slowSignal)
    assert.equal(await (await fetch(`${origin}/fast`)).text(), 'finished')
    assert.ok(fastSignal)
    assert.notEqual(slowSignal, fastSignal)
    assert.equal(slowSignal.aborted, false)
    assert.equal(fastSignal.aborted, false)

    const aborted = once(slowSignal, 'abort', { signal: AbortSignal.timeout(3_000) })
    client.abort()
    await aborted
    assert.equal(slowSignal.aborted, true)
    assert.equal(fastSignal.aborted, false)
    assert.equal(getHttpRequestSignal(), undefined)
  } finally {
    client.abort()
  }
})

test('reports source and application errors without reporting interrupted response streams', {
  timeout: 5_000,
}, async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  /** @type {Map<string, (Error & { code?: string })[]>} */
  const observed = new Map()
  /** @type {Map<string, Readable>} */
  const streams = new Map()
  /** @type {Map<string, AbortSignal>} */
  const signals = new Map()
  const boundOwner = new AbortController()
  const failure = new Error('upstream stream rejected')
  const cleanupFailure = new Error('upstream cleanup failed')
  const ownerFailure = new Error('independently cancelled upstream')
  const handlerFailure = Object.assign(new Error('handler rejected when the client left'), {
    code: 'ERR_STREAM_PREMATURE_CLOSE',
  })
  const explicit = Object.assign(new Error('application reported an error'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
  let listeningForErrors = false
  app.http.use(async (request, next) => {
    if (!listeningForErrors) {
      listeningForErrors = true
      request.app.on('error', (error, context) => {
        const errors = observed.get(context.path) ?? []
        errors.push(error)
        observed.set(context.path, errors)
      })
    }
    await next()
  })
  app.http.route('GET', '/:kind', async request => {
    const kind = request.params.kind
    const signal = getHttpRequestSignal()
    assert.ok(kind && signal)
    signals.set(kind, signal)
    if (kind === 'handler') {
      request.respond = false
      request.res.write('first')
      await once(signal, 'abort')
      throw handlerFailure
    }
    if (kind === 'explicit') {
      signal.addEventListener('abort', () => request.onerror(explicit), { once: true })
    }
    if (kind === 'bound-owner') request.res.once('close', () => process.nextTick(() => request.onerror(explicit)))
    const owner = kind === 'owner-signal' ? new AbortController() : undefined
    if (owner) signal.addEventListener('abort', () => owner.abort(ownerFailure), { once: true })
    let started = false
    const body = new Readable({
      signal: kind === 'signal' ? signal : kind === 'bound-owner' ? boundOwner.signal : owner?.signal,
      read() {
        if (started) return
        started = true
        this.push('first')
      },
      destroy(error, callback) { callback(kind === 'stream-cleanup' ? cleanupFailure : error) },
    })
    if (kind === 'bound-owner') bindHttpResponseSignal(body, boundOwner.signal)
    streams.set(kind, body)
    request.body = body
  })

  const listener = await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`
  const scenarios = [
    'plain', 'signal', 'handler', 'explicit', 'stream-cleanup', 'owner-signal', 'bound-owner',
    'upstream-close', 'upstream-error',
  ]
  for (const kind of scenarios) {
    const controller = new AbortController()
    t.after(() => controller.abort())
    const response = await fetch(`${origin}/${kind}`, { signal: controller.signal })
    const reader = response.body?.getReader()
    assert.equal(new TextDecoder().decode((await reader?.read())?.value), 'first')
    const signal = signals.get(kind)
    assert.ok(signal)
    const aborted = once(signal, 'abort', { signal: AbortSignal.timeout(1_000) })
    if (kind === 'bound-owner') {
      boundOwner.abort(ownerFailure)
      assert.ok(reader)
      await assert.rejects(reader.read(), TypeError)
    } else if (kind === 'upstream-close' || kind === 'upstream-error') {
      streams.get(kind)?.destroy(kind === 'upstream-error' ? failure : undefined)
      assert.ok(reader)
      await assert.rejects(reader.read(), TypeError)
    } else {
      controller.abort()
    }
    await aborted
  }
  await listener.dispose()
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(observed.get('/plain'), undefined)
  assert.deepEqual(observed.get('/signal'), undefined)
  assert.deepEqual(observed.get('/handler'), [handlerFailure])
  assert.deepEqual(observed.get('/explicit'), [explicit])
  assert.deepEqual(observed.get('/stream-cleanup'), [cleanupFailure])
  assert.equal(observed.get('/owner-signal')?.[0]?.code, 'ABORT_ERR')
  assert.equal(observed.get('/owner-signal')?.[0]?.cause, ownerFailure)
  assert.deepEqual(observed.get('/bound-owner'), [explicit])
  assert.equal(observed.get('/upstream-close')?.[0]?.code, 'ERR_STREAM_PREMATURE_CLOSE')
  const upstreamErrors = observed.get('/upstream-error')
  assert.ok(upstreamErrors)
  assert.ok(upstreamErrors.includes(failure))
  assert.ok(upstreamErrors.every(error => error === failure))
})

test('bound streams preserve Koa body, header, HEAD and empty response semantics', { timeout: 5_000 }, async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  /** @type {string[]} */
  const readPaths = []
  app.http.route('GET', '/:code', request => {
    const controller = new AbortController()
    const path = request.path
    const body = Readable.from((function* () {
      readPaths.push(path)
      yield 'sent'
    })(), { signal: controller.signal })
    bindHttpResponseSignal(body, controller.signal)
    request.set('x-source', 'bound')
    request.type = 'text'
    request.status = Number(request.params.code)
    request.body = body
  })
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`
  const sent = await fetch(`${origin}/200`)
  assert.match(sent.headers.get('content-type') ?? '', /^text\/plain/)
  assert.equal(sent.headers.get('x-source'), 'bound')
  assert.equal(await sent.text(), 'sent')
  const head = await fetch(`${origin}/200`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.match(head.headers.get('content-type') ?? '', /^text\/plain/)
  assert.equal(await head.text(), '')
  for (const status of [204, 205, 304]) {
    const response = await fetch(`${origin}/${status}`)
    assert.equal(response.status, status)
    assert.equal(response.headers.get('x-source'), 'bound')
    assert.equal(response.headers.get('content-type'), null)
    assert.equal(await response.text(), '')
  }
  assert.deepEqual(readPaths, ['/200'])
})
