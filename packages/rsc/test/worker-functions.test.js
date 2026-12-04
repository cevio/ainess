import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as rsc from '@ainess/rsc'
import { startRscWorker } from '@ainess/rsc/worker'

const entry = new URL('./fixtures/worker-functions.mjs', import.meta.url)
const target = { moduleId: 'example', buildId: 'v1', functionId: 'echo' }

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-worker-functions-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return join(directory, 'worker.log')
}

/** @param {string} viewer @param {AsyncIterable<Uint8Array>} [body] */
function request(viewer, body = (async function* () { yield Uint8Array.of(2, 255) })()) {
  return { target, contentType: 'text/plain', context: { viewer }, body }
}

test('Worker advertises optional functions and transfers input and output byte streams', {
  timeout: 5_000,
}, async t => {
  const logFile = await fixture(t)
  const worker = await startRscWorker(entry, { workerData: { logFile, allowFunctions: true } })
  try {
    assert.ok(worker.functions)
    const stream = await worker.functions.invoke(request('alice'))
    const chunks = []
    for await (const part of stream.flight) chunks.push(part)
    await stream.close()
    await stream.close()
    assert.deepEqual(chunks, [new TextEncoder().encode('text/plain:alice'), Uint8Array.of(2, 255)])
    assert.equal(await readFile(logFile, 'utf8'), 'alice:false\n')
    await assert.rejects(worker.functions.invoke({ ...request('wrong'), target: { ...target, buildId: 'v2' } }),
      error => error instanceof rsc.RscFunctionError && error.code === 'BUILD_MISMATCH')
  } finally {
    await worker.close()
  }
  const renderingOnly = await startRscWorker(entry, { workerData: { logFile } })
  try {
    assert.equal(renderingOnly.functions, undefined)
  } finally {
    await renderingOnly.close()
  }
})

test('returning a Worker function Flight stream also stops its argument producer', { timeout: 5_000 }, async t => {
  const logFile = await fixture(t)
  const worker = await startRscWorker(entry, { workerData: { logFile, allowFunctions: true } })
  let stopped = () => {}
  const endOfUpload = new Promise(resolve => { stopped = () => resolve(undefined) })
  try {
    assert.ok(worker.functions)
    /** @type {AsyncIterable<Uint8Array>} */
    const body = {
      [Symbol.asyncIterator]() {
        return {
          async next() { return { done: false, value: Uint8Array.of(1) } },
          async return() { stopped(); return { done: true, value: undefined } },
        }
      },
    }
    const stream = await worker.functions.invoke(request('pause', body))
    const iterator = stream.flight[Symbol.asyncIterator]()
    await iterator.next()
    assert.deepEqual((await iterator.next()).value, Uint8Array.of(1))
    await iterator.return?.()
    await endOfUpload
    assert.equal(await readFile(logFile, 'utf8'), 'pause:true\n')
  } finally {
    await worker.close()
  }
})

test('an unread Worker function never starts, even while other functions run', { timeout: 5000 }, async t => {
  const count = new Int32Array(new SharedArrayBuffer(8))
  const worker = await startRscWorker(entry, { workerData: { logFile: await fixture(t), allowFunctions: true,
    count: count.buffer } })
  try {
    const functions = worker.functions
    assert.ok(functions)
    /** @param {AbortSignal} [signal] */
    const open = signal => functions.invoke({
      ...request('alice', (async function* () { yield Buffer.from('[]') })()),
      target: { ...target, functionId: 'count' }, signal,
    })
    const unread = await open()
    const subscription = await functions.invoke({ ...request('alice'), target: { ...target, functionId: 'subscribe' } })
    const acquired = await open()
    const iterator = acquired.flight[Symbol.asyncIterator]()
    const caller = new AbortController()
    const canceled = await open(caller.signal)
    caller.abort(new Error('left before reading'))
    const active = await open()
    const chunks = []
    for await (const bytes of active.flight) chunks.push(bytes)
    assert.ok(chunks.length)
    await active.close()
    await Promise.all([unread.close(), iterator.return?.(), canceled.close(), subscription.close()])
    assert.deepEqual([...count], [1, 0], 'An unused function response should leave its producer untouched')
  } finally {
    await worker.close()
  }
})

test('Worker Flight preserves typed and ordinary failures from the first or a later read', async t => {
  const worker = await startRscWorker(entry, { workerData: { logFile: await fixture(t), allowFunctions: true } })
  try {
    const functions = worker.functions
    assert.ok(functions)
    for (const viewer of ['first', 'after', 'ordinary']) {
      const result = await functions.invoke({ ...request(viewer), target: { ...target, functionId: 'late' } })
      const reader = result.flight[Symbol.asyncIterator]()
      if (viewer === 'after') assert.deepEqual((await reader.next()).value, Uint8Array.of(1))
      await assert.rejects(reader.next(), error => viewer === 'ordinary'
        ? error instanceof TypeError && error.message === 'ordinary reader failure'
        : error instanceof rsc.RscFunctionError && error.code === 'INVALID_ARGUMENTS')
      await result.close()
    }
  } finally {
    await worker.close()
  }
})

test('Worker preserves the Flight read failure and exposes the cleanup failure through close', {
  timeout: 5_000,
}, async t => {
  const worker = await startRscWorker(entry, { workerData: { logFile: await fixture(t), allowFunctions: true } })
  try {
    const functions = worker.functions
    assert.ok(functions)
    for (const viewer of ['cleanup-only', 'both']) {
      const result = await functions.invoke({ ...request(viewer), target: { ...target, functionId: 'late' } })
      const reader = result.flight[Symbol.asyncIterator]()
      if (viewer === 'cleanup-only') {
        assert.deepEqual((await reader.next()).value, Uint8Array.of(1))
        await assert.rejects(reader.next(), /Worker cleanup failed/)
      } else {
        await assert.rejects(reader.next(), { name: 'RscFunctionError', code: 'INVALID_ARGUMENTS' })
      }
      await assert.rejects(result.close(), /Worker cleanup failed/)
    }
  } finally {
    await worker.close()
  }
})
