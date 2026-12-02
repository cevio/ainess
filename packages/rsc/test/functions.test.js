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
