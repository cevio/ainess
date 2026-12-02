import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createRscBrowserDecoder } from '@ainess/rsc/flight/browser'
import { createRscSsrDecoder } from '@ainess/rsc/flight/ssr'

const execute = promisify(execFile)
const producer = fileURLToPath(new URL('./fixtures/flight-producer.mjs', import.meta.url))
const ssr = new URL('../dist/flight/ssr.js', import.meta.url).href
const rootError = Buffer.from('0:E{"digest":"failed-root","message":"render failed","stack":[],"env":"Server"}\n')

test('SSR stops a live Node stream when the Flight root rejects', async t => {
  const source = new PassThrough()
  t.after(() => { source.destroy() })
  const decode = createRscSsrDecoder(() => ({}))
  const result = decode(source)
  source.write(rootError)
  await assert.rejects(async () => result, { digest: 'failed-root' })
  assert.equal(source.destroyed, true)
})

test('SSR returns a still-open Flight iterator after a rejected root', async () => {
  let first = true
  let returns = 0
  /** @type {AsyncIterable<Uint8Array>} */
  const source = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (!first) return new Promise(() => {})
          first = false
          return { done: false, value: rootError }
        },
        async return() {
          returns++
          return { done: true, value: undefined }
        },
      }
    },
  }
  const decode = createRscSsrDecoder(() => ({}))
  await assert.rejects(async () => decode(source), { digest: 'failed-root' })
  await nextTurn()
  assert.equal(returns, 1)
})

test('SSR continues reading deferred Flight data after the root resolves', async () => {
  const source = new PassThrough()
  const decode = createRscSsrDecoder(() => ({}))
  const result = decode(source)
  source.write('0:["$@1"]\n')
  const view = await result
  assert.ok(Array.isArray(view))
  source.end('1:"delayed"\n')
  assert.equal(await view[0], 'delayed')
})

test('a browser Flight decode failure cancels a still-open response and releases its reader', async () => {
  const { stdout: payload } = await execute(
    process.execPath, ['--conditions=react-server', producer, 'catalog', 'test', '3'],
    { encoding: 'buffer', env: { ...process.env, NODE_ENV: 'development' } },
  )
  const cancellations = []
  const flight = new ReadableStream({
    start(controller) { controller.enqueue(payload) },
    cancel(reason) { cancellations.push(reason) },
  })
  const decode = createRscBrowserDecoder(() => ({}), { mode: 'production' })
  await assert.rejects(async () => decode(flight), /#504|development version of React/)
  assert.equal(cancellations.length, 1)
  assert.equal(flight.locked, false)
  const fresh = new Response('0:"recovered"\n')
  assert.ok(fresh.body)
  assert.equal(await decode(fresh.body), 'recovered')
})

test('SSR rejects an unfinished Flight when its Node stream closes without an error', { timeout: 1_000 }, async () => {
  const source = new PassThrough()
  const decode = createRscSsrDecoder(() => ({}))
  const rejected = assert.rejects(async () => decode(source), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
  source.destroy()
  await rejected
})

test('a Flight decode error returns its iterator and a subsequent render can proceed', { timeout: 10_000 }, async () => {
  const { stdout: payload } = await execute(
    process.execPath,
    ['--conditions=react-server', producer, 'catalog', 'test', '3'],
    { encoding: 'buffer', env: { ...process.env, NODE_ENV: 'development' }, timeout: 5_000 },
  )
  const probe = `
    import assert from 'node:assert/strict'
    import { PassThrough } from 'node:stream'
    const { createRscSsrDecoder } = await import(process.argv[1])
    const decode = createRscSsrDecoder(async () => ({}))
    const payload = Buffer.from(process.argv[2], 'base64')
    const mismatch = /created by a development version of React/
    const liveStream = new PassThrough()
    const rejected = assert.rejects(async () => decode(liveStream), mismatch)
    setImmediate(() => liveStream.write(payload))
    await rejected
    assert.equal(liveStream.destroyed, true)

    let returned = 0
    let read = false
    const stream = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            assert.equal(read, false, 'a failed Flight should stop reading')
            read = true
            return { done: false, value: payload }
          },
          return: async () => {
            returned++
            return { done: true }
          },
        }
      },
    }
    await assert.rejects(async () => decode(stream), mismatch)
    assert.equal(returned, 1)
    const nextRequest = (async function* () { yield Buffer.from('0:"next request"\\n') })()
    assert.equal(await decode(nextRequest), 'next request')
  `
  await execute(
    process.execPath,
    ['--input-type=module', '--eval', probe, ssr, payload.toString('base64')],
    { env: { ...process.env, NODE_ENV: 'production' }, timeout: 5_000 },
  )
})
