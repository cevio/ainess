import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { RscRenderError } from '../dist/renderer.js'
import { startRscWorker } from '../dist/worker.js'

const entry = new URL('./fixtures/worker.mjs', import.meta.url)

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-worker-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return join(directory, 'worker.log')
}

/** @param {string} id @param {'wait' | 'exit' | 'unread' | 'stream-error'} [mode] */
function request(id, mode) {
  return {
    target: { moduleId: 'notes', buildId: 'v1', entryId: 'summary' },
    input: { id, mode },
    context: { reader: 'alice' },
  }
}

/** @param {AsyncIterable<Uint8Array>} flight */
async function collect(flight) {
  const chunks = []
  for await (const chunk of flight) chunks.push(chunk)
  return chunks
}

test('transfers renderer bytes and validates a named entry inside the worker', { timeout: 5_000 }, async (t) => {
  const logFile = await fixture(t)
  const worker = await startRscWorker(entry, { workerData: { logFile } })
  try {
    await assert.rejects(worker.render({ ...request('wrong'), target: { ...request('wrong').target, buildId: 'v2' } }),
      { code: 'BUILD_MISMATCH' })
    await assert.rejects(worker.render({ ...request('bad'), input: () => {} }), { name: 'DataCloneError' })
    const result = await worker.render(request('one'))
    const chunks = await collect(result.flight)
    assert.equal(new TextDecoder().decode(chunks[0]), 'summary:one:alice:rsc')
    assert.deepEqual(chunks[1], Uint8Array.of(255))
    await result.close()
  } finally {
    await worker.close()
  }
  assert.equal(await readFile(logFile, 'utf8'), 'released:one:false\ndisposed\n')
})

test('early return and caller cancellation clean up only their own renders', { timeout: 5_000 }, async (t) => {
  const logFile = await fixture(t)
  const worker = await startRscWorker(entry, { workerData: { logFile } })
  try {
    const reason = new Error('reader left')
    const caller = new AbortController()
    const first = await worker.render(request('early', 'wait'))
    const second = await worker.render({ ...request('abort', 'wait'), signal: caller.signal })
    const third = await worker.render(request('full'))
    for await (const bytes of first.flight) {
      assert.equal(new TextDecoder().decode(bytes), 'summary:early:alice:rsc')
      break
    }
    const reader = second.flight[Symbol.asyncIterator]()
    assert.equal((await reader.next()).done, false)
    const pending = reader.next()
    caller.abort(reason)
    await assert.rejects(pending, (error) => error === reason)
    assert.equal((await collect(third.flight)).length, 2)
    assert.match(await readFile(logFile, 'utf8'), /released:early:true\nreleased:abort:true\nreleased:full:false\n/)
  } finally {
    await worker.close()
  }
})

test('a render error after the first Worker chunk keeps its dispatch type', { timeout: 5000 }, async t => {
  const worker = await startRscWorker(entry, { workerData: { logFile: await fixture(t) } })
  try {
    const result = await worker.render(request('later', 'stream-error'))
    const reader = result.flight[Symbol.asyncIterator]()
    assert.equal((await reader.next()).done, false)
    await assert.rejects(reader.next(), error => error instanceof RscRenderError && error.code === 'ENTRY_NOT_FOUND')
    await result.close()
  } finally {
    await worker.close()
  }
})

test('startup failures and cancellation reject before readiness', { timeout: 5_000 }, async (t) => {
  const logFile = await fixture(t)
  await assert.rejects(startRscWorker(entry, { workerData: { logFile, startup: 'fail' } }), /initialization failed/)
  const starter = new AbortController()
  const start = startRscWorker(entry, { workerData: { logFile, startup: 'wait' }, signal: starter.signal })
  starter.abort(new Error('stop startup'))
  await assert.rejects(start, /stop startup/)
})

test('returning a never-read worker iterator waits for renderer cleanup', { timeout: 5_000 }, async (t) => {
  const logFile = await fixture(t)
  await writeFile(logFile, '')
  const worker = await startRscWorker(entry, { workerData: { logFile } })
  try {
    const result = await worker.render(request('unread', 'unread'))
    const reader = result.flight[Symbol.asyncIterator]()
    assert.equal((await reader.return?.())?.done, true)
    assert.match(await readFile(logFile, 'utf8'), /closed:unread/)
  } finally {
    await worker.close()
  }
})

test('return interrupts an outstanding worker read', { timeout: 5_000 }, async (t) => {
  const logFile = await fixture(t)
  const worker = await startRscWorker(entry, { workerData: { logFile } })
  try {
    const result = await worker.render(request('waiting', 'wait'))
    const reader = result.flight[Symbol.asyncIterator]()
    assert.equal((await reader.next()).done, false)
    const pending = reader.next()
    void pending.catch(() => {})
    const returned = await Promise.race([reader.return?.(), delay(1_000, undefined, { ref: false })])
    assert.equal(returned?.done, true, 'return must interrupt the read waiting for cancellation')
    assert.equal((await pending).done, true)
    assert.match(await readFile(logFile, 'utf8'), /released:waiting:true/)
  } finally {
    await worker.close()
  }
})

test('worker exit rejects active and subsequent renders', { timeout: 5_000 }, async (t) => {
  const logFile = await fixture(t)
  const worker = await startRscWorker(entry, { workerData: { logFile } })
  try {
    const result = await worker.render(request('exit', 'exit'))
    await assert.rejects(collect(result.flight), /closed|exited/i)
    await assert.rejects(async () => collect((await worker.render(request('after'))).flight), /closed|exited/i)
  } finally {
    await assert.rejects(worker.close(), /exited with code 19/i)
  }
})

test('owner shutdown cancels active streams before disposal and is idempotent', { timeout: 5_000 }, async (t) => {
  const logFile = await fixture(t)
  const worker = await startRscWorker(entry, { workerData: { logFile } })
  const requestStream = await worker.render(request('active', 'wait'))
  const reader = requestStream.flight[Symbol.asyncIterator]()
  assert.equal((await reader.next()).done, false)
  const closing = worker.close()
  assert.equal(worker.close(), closing)
  await closing
  assert.equal(await readFile(logFile, 'utf8'), 'released:active:true\ndisposed\n')
  await assert.rejects(worker.render(request('after')), /closed/i)
})

test('a worker that cannot dispose is forcibly stopped at the shutdown deadline', { timeout: 5_000 }, async (t) => {
  const logFile = await fixture(t)
  const worker = await startRscWorker(entry, { workerData: { logFile, disposal: 'wait' }, shutdownTimeoutMs: 40 })
  await assert.rejects(worker.close(), { name: 'TimeoutError' })
  await assert.rejects(worker.render(request('after')), /closed/i)
})
