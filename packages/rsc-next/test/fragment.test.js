import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareRscNextFragment, prepareRscNextNavigationFragment } from '../dist/fragment.js'

/** @typedef {import('@ainess/rsc').RscRenderStream} RscRenderStream */

const target = { moduleId: 'catalog', buildId: 'v1', entryId: 'card' }
const controller = new AbortController()
const request = { target, input: { title: 'one' }, context: { private: true }, signal: controller.signal }
const browserBuild = { moduleId: 'catalog', buildId: 'v1', url: '/catalog/v1/index.js' }

/** @template T */
function deferred() {
  /** @type {(value: T) => void} */
  let resolve = () => {}
  /** @type {Promise<T>} */
  const promise = new Promise(complete => { resolve = complete })
  return { promise, resolve }
}

/** @param {string} text */
function renderer(text) {
  let closed = 0
  /** @type {import('@ainess/rsc').RscRenderRequest | undefined} */
  let received
  const bytes = Buffer.from(text)
  return {
    get closed() { return closed },
    get received() { return received },
    /** @param {import('@ainess/rsc').RscRenderRequest} options */
    async render(options) {
      received = options
      const flight = (async function* () { yield bytes.subarray(0, 3); yield bytes.subarray(3) })()
      return { flight, close: async () => { closed++ } }
    },
  }
}

test('prepares the SSR fragment and preserves the exact Flight bytes as serializable data', async () => {
  const row = '0:"hello & <world>"\n'
  const source = renderer(row)
  const fragment = await prepareRscNextFragment(source, request, {
    id: 'listing',
    browserBuild,
    actionPath: '/actions/catalog',
  })
  assert.deepEqual(fragment, {
    id: 'listing',
    html: 'hello &amp; &lt;world&gt;',
    flight: Buffer.from(row).toString('base64'),
    mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    browserBuild,
    actionPath: '/actions/catalog',
  })
  assert.equal(source.received?.input, request.input)
  assert.equal(source.received?.context, request.context)
  assert.equal(source.closed, 1)
})

const clientReference = '1:I["catalog/v1/title",[],"label",1]\n'

test('concurrent fragments share one immutable SSR index and resolve their own Flight models', async () => {
  let indexLoads = 0
  let moduleLoads = 0
  const ssrBuild = {
    moduleId: 'catalog',
    buildId: 'v1',
    load() {
      indexLoads++
      return { clientModules: { title() { moduleLoads++; return { label: 'shared' } } } }
    },
  }
  const sources = ['one', 'two'].map(label => renderer(clientReference + `0:["$1","${label}"]\n`))
  const options = { id: 'listing', ssrBuild }
  const both = await Promise.all(sources.map(source => prepareRscNextFragment(source, request, options)))
  assert.deepEqual(both.map(fragment => fragment.html), ['shared<!-- -->one', 'shared<!-- -->two'])
  assert.deepEqual(sources.map(source => source.closed), [1, 1])
  const later = await prepareRscNextFragment(renderer(clientReference + '0:"$1"\n'), request, options)
  assert.equal(later.html, 'shared')
  assert.equal(indexLoads, 1)
  assert.equal(moduleLoads, 1)
})

test('isolates SSR indexes from other builds with the same identifiers', async () => {
  const source = renderer(clientReference + '0:"$1"\n')
  const indexes = ['first', 'second'].map(label => ({
    moduleId: 'catalog',
    buildId: 'v1',
    load: () => ({ clientModules: { title: () => ({ label }) } }),
  }))
  const fragments = await Promise.all(indexes.map(ssrBuild => prepareRscNextFragment(source, request, {
    id: 'listing', ssrBuild,
  })))
  assert.deepEqual(fragments.map(fragment => fragment.html), ['first', 'second'])
})

test('shared SSR decoding retries a failed index or module load', async () => {
  let indexLoads = 0
  let moduleLoads = 0
  const ssrBuild = {
    moduleId: 'catalog',
    buildId: 'v1',
    load() {
      if (++indexLoads === 1) throw new Error('index unavailable')
      return { clientModules: {
        title() {
          if (++moduleLoads === 1) throw new Error('module unavailable')
          return { label: 'recovered' }
        },
      } }
    },
  }
  const options = { id: 'listing', ssrBuild }
  const render = () => prepareRscNextFragment(renderer(clientReference + '0:"$1"\n'), request, options)
  await assert.rejects(render(), /index unavailable/)
  await assert.rejects(render(), /module unavailable/)
  assert.deepEqual((await Promise.all([render(), render()])).map(fragment => fragment.html), ['recovered', 'recovered'])
  assert.deepEqual([indexLoads, moduleLoads], [2, 2])
})

test('keeps decoder caches for the two React modes separate', async () => {
  let indexLoads = 0
  const ssrBuild = {
    moduleId: 'catalog',
    buildId: 'v1',
    load() {
      indexLoads++
      return { clientModules: { title: () => ({ label: 'module' }) } }
    },
  }
  const options = { id: 'listing', ssrBuild }
  const previous = process.env.NODE_ENV
  try {
    for (const mode of ['production', 'development', 'production']) {
      Reflect.set(process.env, 'NODE_ENV', mode)
      const result = await prepareRscNextFragment(renderer(clientReference + '0:"$1"\n'), request, options)
      assert.equal(result.mode, mode)
      assert.equal(result.html, 'module')
    }
    assert.equal(indexLoads, 2)
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV')
    else Reflect.set(process.env, 'NODE_ENV', previous)
  }
})

test('rejects mismatched module indexes before opening the renderer', async () => {
  const source = renderer('0:"hello"\n')
  await assert.rejects(prepareRscNextFragment(source, request, {
    id: 'listing',
    browserBuild: { ...browserBuild, buildId: 'v2' },
  }), /browser build.*target/i)
  await assert.rejects(prepareRscNextFragment(source, request, {
    id: 'listing',
    ssrBuild: { ...browserBuild, buildId: 'v2', load: () => { throw new Error('unexpected load') } },
  }), /ssr build.*target/i)
  assert.equal(source.received, undefined)
})

test('captures the selected browser build before asynchronous rendering starts', async () => {
  const source = renderer('0:"hello"\n')
  const build = { ...browserBuild, internal: 'private property' }
  const pending = prepareRscNextFragment(source, request, { id: 'listing', browserBuild: build })
  build.buildId = 'v2'
  build.url = '/catalog/v2/index.js'
  const fragment = await pending
  assert.deepEqual(fragment.browserBuild, browserBuild)
})

test('bounds all Flight bytes including trailing rows and releases the renderer', async () => {
  const source = renderer('0:"x"\n1:"extra"\n')
  await assert.rejects(prepareRscNextFragment(source, request, {
    id: 'listing',
    maxInlineFlightBytes: 8,
  }), /Flight.*8 bytes/)
  assert.equal(source.closed, 1)
  assert.equal(source.received?.signal?.aborted, true)
})

for (const cleanup of ['throws', 'rejects']) {
  test(`reports the primary SSR fragment failure when cleanup ${cleanup}`, async () => {
    for (const flightFailure of [undefined, new Error('Flight read failed')]) {
      const cleanupFailure = new Error('Fragment cleanup failed')
      let closed = 0
      const source = {
        async render() {
          return {
            flight: (async function* () {
              if (flightFailure) throw flightFailure
              yield Buffer.from('0:"hello"\n')
            })(),
            close() {
              closed++
              if (cleanup === 'throws') throw cleanupFailure
              return Promise.reject(cleanupFailure)
            },
          }
        },
      }
      await assert.rejects(prepareRscNextFragment(source, request, { id: 'listing' }),
        error => error === (flightFailure ?? cleanupFailure))
      assert.equal(closed, 1)
    }
  })
}

test('abort closes an open renderer if its Flight next call is stalled', async () => {
  const controller = new AbortController()
  const entered = deferred()
  const close = deferred()
  let closed = 0
  /** @type {import('@ainess/rsc').RscRenderer} */
  const source = {
    async render() {
      return {
        flight: (async function* () {
          entered.resolve(undefined)
          await close.promise
        })(),
        async close() {
          closed++
          close.resolve(undefined)
        },
      }
    },
  }
  const result = prepareRscNextFragment(source, { ...request, signal: controller.signal }, { id: 'listing' })
  const reason = new Error('request ended')
  await entered.promise
  controller.abort(reason)
  await assert.rejects(result, error => error === reason)
  assert.equal(closed, 1)
})

test('an opening renderer is closed when it arrives after cancellation', async () => {
  const controller = new AbortController()
  /** @type {{ promise: Promise<RscRenderStream>, resolve: (value: RscRenderStream) => void }} */
  const open = deferred()
  const closed = deferred()
  const result = prepareRscNextFragment({ render: () => open.promise }, {
    ...request,
    signal: controller.signal,
  }, { id: 'listing' })
  const reason = new Error('request ended before open')
  controller.abort(reason)
  await assert.rejects(result, error => error === reason)
  open.resolve({
    flight: (async function* () { throw new Error('unexpected Flight consumption') })(),
    async close() { closed.resolve(undefined) },
  })
  await closed.promise
})

test('navigation opens only on demand, yields bytes before a slow tail, and closes BYOB reads', async () => {
  const first = Buffer.from('first')
  const tail = deferred()
  let opened = 0
  let pulledTail = false
  let closed = 0
  /** @type {import('@ainess/rsc').RscRenderer} */
  const source = {
    async render(options) {
      opened++
      assert.equal(options.identifierPrefix, 'listing')
      assert.equal(options.input, request.input)
      assert.equal(options.context, request.context)
      return {
        flight: (async function* () {
          yield first
          pulledTail = true
          await tail.promise
          yield Buffer.alloc(0)
          yield Buffer.from('last')
        })(),
        async close() { closed++ },
      }
    },
  }
  const fragment = prepareRscNextNavigationFragment(source, request, {
    id: 'listing', browserBuild, actionPath: '/actions',
  })
  assert.equal(fragment.kind, 'navigation')
  assert.equal(fragment.actionPath, '/actions')
  assert.deepEqual(fragment.browserBuild, browserBuild)
  assert.equal(Object.hasOwn(fragment, 'html'), false)
  const reader = fragment.flight.getReader({ mode: 'byob' })
  assert.equal(opened, 0)
  assert.equal(Buffer.from((await reader.read(new Uint8Array(16))).value ?? []).toString(), 'first')
  assert.equal(first.toString(), 'first')
  assert.equal(pulledTail, false)
  const second = reader.read(new Uint8Array(16))
  tail.resolve(undefined)
  assert.equal(Buffer.from((await second).value ?? []).toString(), 'last')
  assert.equal((await reader.read(new Uint8Array(16))).done, true)
  assert.equal(closed, 1)
})

test('navigation validates options and enforces the byte limit after emitting earlier data', async () => {
  const source = renderer('0:"extra bytes"\n')
  assert.throws(() => prepareRscNextNavigationFragment(source, request, {
    id: 'listing', browserBuild: { ...browserBuild, buildId: 'v2' },
  }), /browser build.*target/i)
  assert.throws(() => prepareRscNextNavigationFragment(source, request, {
    id: 'listing', maxFlightBytes: 0,
  }), /positive.*Flight.*limit/i)
  assert.equal(Boolean(source.received), false)
  const { flight } = prepareRscNextNavigationFragment(source, request, {
    id: 'listing', maxFlightBytes: 3,
  })
  const reader = flight.getReader()
  assert.equal((await reader.read()).value?.byteLength, 3)
  await assert.rejects(reader.read(), /Flight.*3 bytes/i)
  assert.equal(source.received?.signal?.aborted, true)
  assert.equal(source.closed, 1)
})

test('canceling an unread navigation never opens its renderer', async () => {
  const source = renderer('0:"unread"\n')
  const { flight } = prepareRscNextNavigationFragment(source, request, { id: 'listing' })
  await flight.cancel()
  assert.equal(source.received, undefined)
  assert.equal(source.closed, 0)
})

test('navigation cancel releases a renderer that finishes opening after cancellation', async () => {
  /** @type {{ promise: Promise<RscRenderStream>, resolve: (value: RscRenderStream) => void }} */
  const opened = deferred()
  /** @type {{ promise: Promise<AbortSignal | undefined>, resolve: (value: AbortSignal | undefined) => void }} */
  const started = deferred()
  const closed = deferred()
  const reason = new Error('navigation canceled')
  let closes = 0
  const { flight } = prepareRscNextNavigationFragment({
    render({ signal }) {
      started.resolve(signal)
      return opened.promise
    },
  }, request, { id: 'listing' })
  const reader = flight.getReader()
  const pending = reader.read()
  const signal = await started.promise
  await reader.cancel(reason)
  assert.equal((await pending).done, true)
  assert.equal(signal?.reason, reason)
  opened.resolve({
    flight: (async function* () { throw new Error('unexpected Flight consumption') })(),
    async close() { closes++; closed.resolve(undefined) },
  })
  await closed.promise
  assert.equal(closes, 1)
})

test('navigation aborts an open paused renderer exactly once and preserves the reason', async () => {
  const abort = new AbortController()
  const source = renderer('0:"remaining"\n')
  const { flight } = prepareRscNextNavigationFragment(source, {
    ...request, signal: abort.signal,
  }, { id: 'listing' })
  const reader = flight.getReader()
  assert.equal((await reader.read()).done, false)
  const reason = new Error('request disconnected')
  abort.abort(reason)
  await assert.rejects(reader.read(), error => error === reason)
  assert.equal(source.received?.signal?.reason, reason)
  assert.equal(source.closed, 1)
})
