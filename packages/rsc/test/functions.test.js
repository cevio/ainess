import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { formatRscFunctionReference, parseRscFunctionReference } from '../dist/index.js'

test('function references carry the exact immutable build and reject other path shapes', () => {
  const target = { moduleId: 'catalog', buildId: 'first', functionId: 'save' }
  assert.equal(formatRscFunctionReference(target), 'catalog/first/save')
  assert.deepEqual(parseRscFunctionReference('catalog/first/save'), target)
  for (const reference of ['catalog/save', 'catalog/first/save/more', 'catalog/../save', 'a/b/%63', 'a/b/c\n']) {
    assert.throws(() => parseRscFunctionReference(reference), TypeError)
  }
  assert.throws(() => formatRscFunctionReference({ ...target, functionId: 'a/b' }), TypeError)
})

test('an exact registered action runs in its private context and streams before deferred result data settles', async () => {
  const execute = promisify(execFile)
  await execute(process.execPath, ['--conditions=react-server', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { createRscFlightFunctionInvoker, getRscRenderContext } from '@ainess/rsc/flight/server'

    const moduleId = 'catalog'
    const buildId = 'first'
    let executions = 0
    const gates = new Map()
    const body = async function* (text) { yield new TextEncoder().encode(text) }
    const fn = async (label) => {
      executions++
      const initial = getRscRenderContext()
      await Promise.resolve()
      assert.equal(getRscRenderContext(), initial)
      assert.equal(initial.context, 'private-' + label)
      assert.ok(initial.signal instanceof AbortSignal)
      const later = Promise.withResolvers()
      gates.set(label, later)
      return { label, later: later.promise }
    }
    const invoker = createRscFlightFunctionInvoker({
      manifest: { moduleId, buildId, functions: ['save'] }, functions: new Map([['save', fn]]),
    })
    const request = label => ({ target: { moduleId, buildId, functionId: 'save' },
      contentType: 'text/plain;charset=UTF-8', body: body(JSON.stringify([label])), context: 'private-' + label })
    await assert.rejects(invoker.invoke({ ...request('bad'), target: { moduleId, buildId: 'older', functionId: 'save' } }),
      { code: 'BUILD_MISMATCH' })
    await assert.rejects(invoker.invoke({ ...request('bad'), target: { moduleId, buildId, functionId: 'constructor' } }),
      { code: 'FUNCTION_NOT_FOUND' })
    for (const text of ['{}', 'invalid']) {
      await assert.rejects(invoker.invoke({ ...request('bad'), body: body(text) }), { code: 'INVALID_ARGUMENTS' })
    }
    await assert.rejects(invoker.invoke({ ...request('bad'), contentType: 'application/json' }),
      { code: 'INVALID_ARGUMENTS' })
    assert.equal(executions, 0)

    await Promise.all(['alpha', 'beta'].map(async label => {
      const stream = await invoker.invoke(request(label))
      const iterator = stream.flight[Symbol.asyncIterator]()
      const read = async () => {
        const chunk = await iterator.next()
        assert.equal(chunk.done, false)
        return Buffer.from(chunk.value).toString('utf8')
      }
      try {
        let early = ''
        while (!early.includes('"label":"' + label + '"')) early += await read()
        assert.doesNotMatch(early, /private-|deferred-value/)
        gates.get(label).resolve('deferred-value-' + label)
        let late = ''
        for (;;) {
          const chunk = await iterator.next()
          if (chunk.done) break
          late += Buffer.from(chunk.value).toString('utf8')
        }
        assert.ok(late.includes('deferred-value-' + label))
        assert.doesNotMatch(late, /private-/)
      } finally {
        await stream.close()
      }
    }))
    assert.equal(executions, 2)
    assert.equal(getRscRenderContext(), undefined)
  `], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, NODE_ENV: 'development' },
    timeout: 10_000,
  })
})

test('HTTP owner cancellation releases a native function provider reading a paused upload', async () => {
  await promisify(execFile)(process.execPath, ['--conditions=react-server', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { request } from 'node:http'
    import { setTimeout as delay } from 'node:timers/promises'
    import { Context } from '@deepseek-ai/cordis'
    import { http, httpListener } from '@ainess/http'
    import { createRscFunctionHandler } from '@ainess/rsc/http'
    import { createRscFlightFunctionInvoker } from '@ainess/rsc/flight/server'

    const app = new Context()
    const owner = new AbortController()
    const pulling = Promise.withResolvers()
    const settled = Promise.withResolvers()
    const closed = Promise.withResolvers()
    let executions = 0
    const invoker = createRscFlightFunctionInvoker({
      manifest: { moduleId: 'catalog', buildId: 'first', functions: ['save'] },
      functions: new Map([['save', () => { executions++ }]]),
    })
    let upload
    try {
      await app.plugin(http).await()
      app.http.route('POST', '/actions', createRscFunctionHandler({
        async invoke(options) {
          const iterator = options.body[Symbol.asyncIterator]()
          const body = (async function* () {
            try {
              const first = await iterator.next()
              if (first.done) return
              yield first.value
              const pending = iterator.next()
              pulling.resolve(options.signal)
              const second = await pending
              if (!second.done) yield second.value
            } finally {
              await iterator.return?.()
            }
          })()
          try {
            return await invoker.invoke({ ...options, body })
          } finally {
            settled.resolve()
          }
        },
      }, { authorize: () => null, signal: owner.signal }))
      await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
      upload = request({
        method: 'POST', host: '127.0.0.1', port: app.http.address().port, path: '/actions',
        headers: { 'Content-Type': 'text/plain', 'X-Ainess-Rsc-Function': 'catalog/first/save' },
      })
      upload.on('error', () => {})
      upload.once('close', closed.resolve)
      upload.write('[')
      const signal = await Promise.race([pulling.promise, delay(2_000, undefined, { ref: false })])
      assert.ok(signal, 'provider is waiting for the rest of the input')
      owner.abort()
      assert.equal(signal.aborted, true)
      const released = Promise.all([settled.promise, closed.promise]).then(() => true)
      assert.equal(await Promise.race([released, delay(1_000, false, { ref: false })]), true,
        'provider and incomplete HTTP request should both close without another upload chunk')
      assert.equal(executions, 0)
    } finally {
      upload?.destroy()
      await app.fiber.dispose()
    }
  `], { cwd: fileURLToPath(new URL('../', import.meta.url)), timeout: 7_000 })
})
