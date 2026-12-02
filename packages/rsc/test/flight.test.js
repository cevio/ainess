import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { PassThrough, Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createElement, useState } from 'react'
import { renderToPipeableStream } from 'react-dom/server'
import { createRscBrowserDecoder } from '@ainess/rsc/flight/browser'
import { createRscSsrDecoder } from '@ainess/rsc/flight/ssr'

const run = promisify(execFile)
const producer = fileURLToPath(new URL('./fixtures/flight-producer.mjs', import.meta.url))
const mode = process.env.NODE_ENV === 'production' ? 'production' : 'development'

/** @param {string} moduleId @param {string} buildId @param {string} count */
async function produce(moduleId, buildId, count) {
  const { stdout } = await run(process.execPath, ['--conditions=react-server', producer, moduleId, buildId, count], {
    encoding: 'buffer', timeout: 5_000,
  })
  return stdout
}

/** @param {string} label */
function clientModule(label) {
  return {
    /** @param {{ bytes: Uint8Array }} props */
    Counter({ bytes }) {
      assert.deepEqual([...bytes.subarray(1)], [255, 0])
      const [value] = useState(bytes[0])
      return createElement('button', null, `${label}:${value}`)
    },
  }
}

/** @param {import('react').ReactNode[]} views */
async function renderMarkup(views) {
  const output = new PassThrough()
  const result = buffer(output)
  const [first, second] = views
  const render = renderToPipeableStream(createElement('main', null, first, second), {
    onAllReady() { render.pipe(output) },
    onError(error) { output.destroy(/** @type {Error} */ (error)) },
  })
  return (await result).toString('utf8')
}

test('independent Flight builds can use scoped decoders and share one host React for hooks', { timeout: 10_000 }, async () => {
  const [alpha, beta] = await Promise.all([produce('alpha', 'a1', '3'), produce('beta', 'b1', '7')])
  const alphaId = 'alpha/a1/control'
  const betaId = 'beta/b1/control'

  /** @param {string} id @param {string} label */
  const nodeDecoder = (id, label) => createRscSsrDecoder(async reference => {
    assert.equal(reference, id)
    return clientModule(label)
  })
  const expected = '<main><article data-module="alpha"><button>alpha:3</button></article>'
    + '<article data-module="beta"><button>beta:7</button></article></main>'
  const both = await Promise.all([
    nodeDecoder(alphaId, 'alpha')(Readable.from([alpha])),
    nodeDecoder(betaId, 'beta')(Readable.from([beta])),
  ])
  assert.equal(await renderMarkup(both), expected)

  const clientModules = new Map([[alphaId, clientModule('alpha')], [betaId, clientModule('beta')]])
  const browserDecode = createRscBrowserDecoder(async reference => {
    const visible = clientModules.get(reference)
    assert.ok(visible, `Unknown Flight client module ${reference}`)
    return visible
  }, { mode })
  const browserViews = await Promise.all([alpha, beta].map(bytes => browserDecode(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  }))))
  assert.equal(await renderMarkup(browserViews), expected)
  assert.equal(Object.hasOwn(globalThis, '__webpack_require__'), false)
  assert.equal(Object.hasOwn(globalThis, '__webpack_chunk_load__'), false)
})

test('canceling Flight interrupts a read waiting on a Server Component', { timeout: 10_000 }, async () => {
  await produce('alpha', 'a1', 'abort')
})

test('each decoder can recover when loading a client reference temporarily fails', async () => {
  const bytes = Buffer.from('1:I["catalog/v1/title",[],"label",1]\n0:"$1"\n')
  for (const environment of ['ssr', 'browser']) {
    let attempts = 0
    const load = () => {
      if (++attempts === 1) throw new Error('module temporarily unavailable')
      return { label: 'recovered' }
    }
    const ssr = createRscSsrDecoder(load)
    const browser = createRscBrowserDecoder(load, { mode })
    const decode = () => environment === 'ssr'
      ? ssr(Readable.from([bytes]))
      : browser(new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close() } }))
    await assert.rejects(async () => decode(), /temporarily unavailable/)
    assert.deepEqual(await Promise.all([decode(), decode()]), ['recovered', 'recovered'])
    assert.equal(attempts, 2)
  }
})
