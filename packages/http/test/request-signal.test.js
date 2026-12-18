import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { connect } from 'node:net'
import { addAbortSignal, Readable } from 'node:stream'
import { ReadableStream } from 'node:stream/web'
import test from 'node:test'
import { defineController, http, httpListener } from '@ainess/http'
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
  const failure = Object.assign(new Error('upstream stream rejected'), { code: 'ECONNRESET' })
  const premature = Object.assign(new Error('upstream ended early'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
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
      request.app.silent = true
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
    if (kind === 'manual') signal.addEventListener('abort', () => body.destroy(), { once: true })
    if (kind === 'manual-error') signal.addEventListener('abort', () => body.destroy(premature), { once: true })
    if (kind === 'bound-owner') bindHttpResponseSignal(body, boundOwner.signal)
    streams.set(kind, body)
    request.body = body
  })

  const listener = await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`
  const scenarios = [
    'plain', 'signal', 'manual', 'manual-error', 'handler', 'explicit', 'stream-cleanup', 'owner-signal',
    'bound-owner', 'upstream-close', 'upstream-error', 'upstream-premature',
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
    } else if (kind.startsWith('upstream-')) {
      const error = kind === 'upstream-error' ? failure : kind === 'upstream-premature' ? premature : undefined
      streams.get(kind)?.destroy(error)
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
  assert.deepEqual(observed.get('/manual'), undefined)
  assert.deepEqual(observed.get('/manual-error'), [premature])
  assert.deepEqual(observed.get('/handler'), [handlerFailure])
  assert.deepEqual(observed.get('/explicit'), [explicit])
  assert.deepEqual(observed.get('/stream-cleanup'), [cleanupFailure])
  assert.equal(observed.get('/owner-signal')?.[0]?.code, 'ABORT_ERR')
  assert.equal(observed.get('/owner-signal')?.[0]?.cause, ownerFailure)
  assert.deepEqual(observed.get('/bound-owner'), [explicit])
  assert.deepEqual(observed.get('/upstream-close')?.map(error => error.code), ['ERR_STREAM_PREMATURE_CLOSE'])
  assert.deepEqual(observed.get('/upstream-error'), [failure])
  assert.deepEqual(observed.get('/upstream-premature'), [premature])
})

for (const { kind, delayed, failure, event = 'TCP reset' } of [
  { kind: 'plain' },
  { kind: 'bound', delayed: true },
  { kind: 'fromWeb' },
  { kind: 'writing', failure: 'EPIPE' },
  { kind: 'failing', failure: 'ECONNRESET' },
  { kind: 'asynchronously failing', delayed: true, failure: 'ERR_STREAM_PREMATURE_CLOSE' },
  { kind: 'pending', failure: 'ECONNRESET' },
  { kind: 'pending', event: 'TCP close', failure: 'ERR_STREAM_PREMATURE_CLOSE' },
  { kind: 'late', event: 'TCP close', failure: 'ECONNRESET' },
  { kind: 'late cancelled', event: 'TCP close', failure: 'ERR_STREAM_PREMATURE_CLOSE' },
  { kind: 'already closing', delayed: true, failure: 'ECONNRESET' },
  { kind: 'already closing', delayed: true, event: 'TCP close' },
  { kind: 'plain', event: 'response failure', failure: 'ERR_STREAM_PREMATURE_CLOSE' },
  { kind: 'pending', event: 'response failure', delayed: true, failure: 'ERR_STREAM_PREMATURE_CLOSE' },
]) {
  test(`${event} preserves independent errors for the ${kind} stream`, { timeout: 5_000 }, async t => {
    const app = new Context()
    t.after(() => app.fiber.dispose())
    await app.plugin(http).await()
    /** @type {NodeJS.ErrnoException[]} */
    const observed = []
    const explicit = Object.assign(new Error('application error'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
    const cleanup = failure && Object.assign(new Error('cleanup failed'), { code: failure })
    const responseError = Object.assign(new Error('response failed'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
    /** @type {import('node:http').ServerResponse | undefined} */
    let response
    /** @type {AbortSignal | undefined} */
    let signal
    /** @type {NodeJS.ErrnoException | undefined} */
    let socketError
    const chunk = Buffer.alloc(64 * 1024)
    const body = kind === 'fromWeb' ? Readable.fromWeb(new ReadableStream({
      start(controller) { controller.enqueue(chunk) },
    })) : new Readable({
      read() {
        if (kind === 'writing') this.push(chunk)
      },
      destroy(error, callback) {
        const done = () => callback(cleanup || error)
        // Exercise both orders of source cleanup and response close without relying on timers.
        if (delayed && signal && !signal.aborted) signal.addEventListener('abort', done, { once: true })
        else done()
      },
    })
    app.http.route('GET', '/', request => {
      response = request.res
      signal = getHttpRequestSignal()
      assert.ok(signal)
      request.app.silent = true
      request.app.on('error', error => observed.push(error))
      request.req.socket.once('error', error => { socketError = error })
      signal.addEventListener('abort', () => request.onerror(explicit), { once: true })
      if (kind === 'bound') bindHttpResponseSignal(addAbortSignal(signal, body), signal)
      if (kind === 'late' || kind === 'late cancelled') {
        const caller = signal
        request.res.flushHeaders()
        return once(caller, 'abort').then(() => {
          request.body = kind === 'late cancelled' ? addAbortSignal(caller, body) : body
        })
      }
      request.body = body
      if (kind === 'pending') {
        request.res.flushHeaders()
        return once(signal, 'abort')
      }
      if (kind !== 'fromWeb' && kind !== 'writing') body.push('first')
    })
    await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
    const address = app.http.address()
    assert.ok(address)
    const socket = connect(address.port, '127.0.0.1')
    t.after(() => { socket.destroy() })
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
    await once(socket, 'data')
    assert.ok(signal && response)
    const closed = once(response, 'close')
    if (kind === 'already closing') body.destroy()
    if (event === 'response failure') response.destroy(responseError)
    else if (event === 'TCP close') socket.destroy()
    else socket.resetAndDestroy()
    await closed
    assert.ok(signal.aborted)
    await new Promise(resolve => setImmediate(resolve))
    if (kind === 'writing') assert.ok(socketError?.code === 'EPIPE' || socketError?.code === 'ECONNRESET')
    else if (event === 'response failure') assert.equal(socketError, responseError)
    else assert.equal(socketError?.code, event === 'TCP close' ? undefined : 'ECONNRESET')
    assert.ok(body.closed)
    const expected = event === 'response failure' ? [explicit, responseError] : [explicit]
    if (cleanup) expected.push(cleanup)
    for (const error of expected) assert.ok(observed.includes(error), error.message)
    if (kind === 'already closing' && !cleanup) {
      assert.equal(observed.length, 2)
      assert.equal(observed.find(error => error !== explicit)?.code, 'ERR_STREAM_PREMATURE_CLOSE')
    } else assert.equal(observed.length, expected.length)
  })
}

test('a disconnect cancels all pipelined requests, including responses still waiting for the socket', {
  timeout: 5_000,
}, async t => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  /** @type {Error[]} */
  const errors = []
  /** @type {Array<{ signal: AbortSignal, body: Readable }>} */
  const responses = []
  const events = new EventEmitter()
  app.http.route('GET', '/:kind', defineController(async request => {
    if (!responses.length) {
      request.app.silent = true
      request.app.on('error', error => errors.push(error))
    }
    const signal = getHttpRequestSignal()
    assert.ok(signal)
    const body = new Readable({ read() {} })
    responses.push({ signal, body })
    body.push(request.path)
    if (request.path === '/finite') body.push(null)
    if (request.path === '/late') await once(signal, 'abort')
    if (request.path === '/pending') {
      request.body = body
      events.emit('ready')
      await once(signal, 'abort')
      return
    }
    return body
  }))
  const listener = await app.plugin(httpListener, { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 100 }).await()
  const address = app.http.address()
  assert.ok(address)
  const socket = connect(address.port, '127.0.0.1')
  t.after(() => { socket.destroy() })
  const paths = ['active', 'streaming', 'finite', 'late', 'pending']
  const ready = once(events, 'ready')
  socket.write(paths.map(path => `GET /${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`).join(''))
  await Promise.all([once(socket, 'data'), ready])
  assert.equal(responses.length, paths.length)
  const timeout = AbortSignal.timeout(2_000)
  const aborted = responses.map(({ signal }) => once(signal, 'abort', { signal: timeout }))
  socket.resetAndDestroy()
  await Promise.all(aborted)
  await listener.dispose()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(errors, [])
  assert.ok(responses.every(({ body }) => body.closed))
})

test('binding an already closed stream leaves no listeners waiting for another close', async () => {
  const owner = new AbortController()
  const body = new Readable({ signal: owner.signal, read() {} })
  const closed = new Promise(resolve => body.once('close', resolve))
  owner.abort()
  await closed
  const before = body.listenerCount('close')
  bindHttpResponseSignal(body, owner.signal)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(body.listenerCount('close'), before)
})

test('repeated bindings release their listeners even when the source omits close', async () => {
  const owner = new AbortController()
  const body = Readable.from(['ok'], { signal: owner.signal, emitClose: false })
  const listeners = () => ['error', 'end', 'close'].map(event => body.listenerCount(event))
  const before = listeners()
  bindHttpResponseSignal(body, owner.signal)
  const bound = listeners()
  bindHttpResponseSignal(body, owner.signal)
  assert.deepEqual(listeners(), bound)
  body.resume()
  await once(body, 'end')
  assert.deepEqual(listeners(), before)
})

for (const timing of ['before', 'after']) {
  test(`a bound stream reports cleanup emitted ${timing} controller handoff`, { timeout: 5_000 }, async t => {
    const app = new Context()
    t.after(() => app.fiber.dispose())
    await app.plugin(http).await()
    const cleanup = Object.assign(new Error('cleanup before handoff'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
    /** @type {Error[]} */
    const errors = []
    app.http.route('GET', '/', defineController(async request => {
      request.app.silent = true
      request.app.on('error', error => errors.push(error))
      const owner = new AbortController()
      const body = new Readable({
        signal: owner.signal,
        read() {},
        destroy(_error, callback) { callback(cleanup) },
      })
      bindHttpResponseSignal(body, owner.signal)
      // Aborting inside a microtask can return the closed source before its queued error event.
      await Promise.resolve()
      owner.abort()
      if (timing === 'before') await new Promise(resolve => body.once('close', resolve))
      return body
    }))
    const listener = await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
    const address = app.http.address()
    assert.ok(address)
    const socket = connect(address.port, '127.0.0.1')
    t.after(() => { socket.destroy() })
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
    await once(socket, 'close')
    await listener.dispose()
    assert.deepEqual(errors, [cleanup])
  })
}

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
