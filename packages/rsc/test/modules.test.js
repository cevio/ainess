import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { loadRscRenderer, loadRscSsrBuild } from '../dist/modules.js'
import { createRscClientModuleLoader } from '../dist/flight/modules.js'
import { RSC_FLIGHT_RUNTIME, RSC_MANIFEST } from '../dist/manifest.js'

const source = `export async function* render({ target, input, context, signal }) {
  signal.throwIfAborted()
  yield new TextEncoder().encode(JSON.stringify({ target, input, context }))
}`
const clientIndex = `export const clientModules = { counter: () => import('./counter.mjs') }`

/**
 * @param {import('node:test').TestContext} t
 * @param {{ source?: string; flight?: string; withSsr?: boolean; functions?: string[] }} [options]
 */
async function artifact(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-modules-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  /** @type {Record<string, string>} */
  const files = { 'server.mjs': options.source ?? source }
  if (options.withSsr) {
    files['ssr/index.mjs'] = clientIndex
    files['ssr/counter.mjs'] = `export const label = 'counter from SSR'`
  }
  const manifest = {
    version: 1,
    moduleId: 'catalog',
    buildId: 'build-a',
    entries: ['Summary', 'Detail'],
    ...(options.functions === undefined ? {} : { functions: options.functions }),
    runtime: { ...RSC_FLIGHT_RUNTIME, flight: options.flight ?? RSC_FLIGHT_RUNTIME.flight },
    targets: { server: 'server.mjs', ...(options.withSsr ? { ssr: 'ssr/index.mjs' } : {}) },
    files: await Promise.all(Object.entries(files).map(async ([path, bytes]) => {
      const file = join(directory, path)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, bytes)
      return { path, sha256: createHash('sha256').update(bytes).digest('hex'), size: Buffer.byteLength(bytes) }
    })),
  }
  await writeFile(join(directory, RSC_MANIFEST), JSON.stringify(manifest))
  return { directory, manifest }
}

test('loads the verified server module and binds its render method to the manifest', async t => {
  const { directory, manifest } = await artifact(t)
  const renderer = await loadRscRenderer(directory)
  assert.deepEqual(renderer.manifest, manifest)
  const target = { moduleId: manifest.moduleId, buildId: manifest.buildId, entryId: 'Detail' }
  const request = { target, input: { id: 42 }, context: { viewer: 'reader' } }
  await assert.rejects(renderer.render({ ...request, target: { ...target, buildId: 'stale' } }),
    { code: 'BUILD_MISMATCH' })
  await assert.rejects(renderer.render({ ...request, target: { ...target, entryId: 'Unknown' } }),
    { code: 'ENTRY_NOT_FOUND' })
  const stream = await renderer.render(request)
  try {
    const parts = []
    for await (const chunk of stream.flight) parts.push(chunk)
    assert.deepEqual(JSON.parse(Buffer.concat(parts).toString()), request)
  } finally {
    await stream.close()
  }
  assert.equal(await loadRscSsrBuild(directory), undefined)
})

test('cancelling a server module import stops waiting and allows another caller to finish loading it', async t => {
  const event = 'ainess-test-server-module-evaluating'
  const { directory } = await artifact(t, {
    source: `await new Promise(resolve => process.emit('${event}', resolve))\n${source}`,
  })
  const ready = once(process, event, { signal: AbortSignal.timeout(3000) })
  const caller = new AbortController()
  const loading = loadRscRenderer(directory, { signal: caller.signal })
  const [resume] = await ready
  const other = loadRscRenderer(directory)
  try {
    const reason = new Error('application stopped')
    caller.abort(reason)
    const outcome = await Promise.race([loading.catch(error => error), nextTurn('still loading')])
    assert.equal(outcome, reason)
  } finally {
    resume()
  }
  assert.equal((await other).manifest.buildId, 'build-a')
})

test('a loaded server export failure retains its cause when validation also cancels the caller', async t => {
  const event = 'ainess-test-server-export-failed'
  const { directory } = await artifact(t, { functions: ['save'], source: source + `
    export async function invoke() {}
    export const functionIds = ['save']
    Object.defineProperty(functionIds, '0', { get() {
      process.emit('${event}')
      throw new Error('function export could not be read')
    } })` })
  const caller = new AbortController()
  process.once(event, () => caller.abort(new Error('application stopped')))
  await assert.rejects(loadRscRenderer(directory, { signal: caller.signal }), /function export could not be read/)
  assert.equal(caller.signal.aborted, true)
})

test('loads invocation only when server exports and verified function declarations agree', async t => {
  const code = source + `
    export const functionIds = ['save']
    export const invoke = async () => ({ flight: (async function*() {})(), async close() {} })`
  const valid = await artifact(t, { source: code, functions: ['save'] })
  const renderer = await loadRscRenderer(valid.directory)
  assert.deepEqual(renderer.manifest.functions, ['save'])
  assert.equal(typeof renderer.functions?.invoke, 'function')
  const undeclared = await artifact(t, { source: code })
  await assert.rejects(loadRscRenderer(undeclared.directory), /function declaration/i)
  const missing = await artifact(t, { functions: ['save'] })
  await assert.rejects(loadRscRenderer(missing.directory), /function declaration/i)
  const different = await artifact(t, { source: code, functions: ['delete'] })
  await assert.rejects(loadRscRenderer(different.directory), /function declaration/i)
  const repeatedExport = await artifact(t, { source: code.replace("['save']", "['save', 'save']"), functions: ['save'] })
  await assert.rejects(loadRscRenderer(repeatedExport.directory), /function declaration/i)
  const duplicated = await artifact(t, { source: code, functions: ['save', 'save'] })
  await assert.rejects(loadRscRenderer(duplicated.directory), /duplicate/i)
})

test('verifies hashes and runtime compatibility before loading the declared module', async t => {
  const tampered = await artifact(t)
  await writeFile(join(tampered.directory, 'server.mjs'), source.replace('render', 'forged'))
  await assert.rejects(loadRscRenderer(tampered.directory), /SHA-256 mismatch/)
  const incompatible = await artifact(t, { flight: 'other', source: `throw new Error('unexpected import')` })
  await assert.rejects(loadRscRenderer(incompatible.directory), /Incompatible RSC runtime flight/)
  const noRenderer = await artifact(t, { source: `export const render = 1` })
  await assert.rejects(loadRscRenderer(noRenderer.directory), /render.*function/)
  const cancelled = new Error('deployment cancelled')
  await assert.rejects(loadRscRenderer(tampered.directory, { signal: AbortSignal.abort(cancelled) }),
    (error) => error === cancelled)
})

test('loads the private SSR index from a verified artifact using the same client resolver', async t => {
  const { directory } = await artifact(t, { withSsr: true })
  const build = await loadRscSsrBuild(directory)
  assert.ok(build)
  const load = createRscClientModuleLoader([build])
  assert.equal((await load('catalog/build-a/counter')).label, 'counter from SSR')
  await writeFile(join(directory, 'ssr/counter.mjs'), 'forged source')
  await assert.rejects(loadRscSsrBuild(directory), /RSC artifact size mismatch/)
})

test('scopes client references by module and build and loads each index once', async () => {
  let indexes = 0
  /** @param {string} buildId */
  function build(buildId) {
    return {
      moduleId: 'catalog', buildId,
      async load() {
        indexes++
        return { clientModules: { counter: async () => ({ label: buildId }) } }
      },
    }
  }
  assert.throws(() => createRscClientModuleLoader([build('a'), build('a')]), /duplicate.*catalog\/a/i)
  assert.throws(() => createRscClientModuleLoader([build('../a')]), /identifier/)
  const load = createRscClientModuleLoader([build('a'), build('b')])
  await assert.rejects(load('other/a/counter'), /unknown.*build/i)
  await assert.rejects(load('catalog/a/../counter'), /invalid.*reference/i)
  assert.equal(indexes, 0)
  const modules = await Promise.all([load('catalog/a/counter'), load('catalog/b/counter'), load('catalog/a/counter')])
  assert.deepEqual(modules.map(item => item.label), ['a', 'b', 'a'])
  assert.equal(indexes, 2)
  await assert.rejects(load('catalog/a/constructor'), /unknown.*reference/i)
  assert.equal(indexes, 2)
})

test('rejects malformed client indexes and module values at the loader boundary', async () => {
  assert.throws(() => createRscClientModuleLoader([{
    moduleId: 42, buildId: 'a', load: () => assert.fail('Malformed build must not load'),
  }]), /client build identifier/i)
  const invalidIndex = createRscClientModuleLoader([{
    moduleId: 'catalog', buildId: 'a', load: () => ({ clientModules: { counter: 1 } }),
  }])
  await assert.rejects(invalidIndex('catalog/a/counter'), /client.*loader/i)
  const invalidModule = createRscClientModuleLoader([{
    moduleId: 'catalog', buildId: 'b', load: () => ({ clientModules: { counter: () => null } }),
  }])
  await assert.rejects(invalidModule('catalog/b/counter'), /client.*module/i)
})

test('the client build can use its instance when loading an index', async () => {
  class Build {
    moduleId = 'catalog'
    buildId = 'a'
    #label = 'from this build'
    load() { return { clientModules: { title: () => ({ label: this.#label }) } } }
  }
  const build = new Build()
  const load = createRscClientModuleLoader([build])
  build.load = () => { throw new Error('replacement was never registered') }
  assert.deepEqual(await load('catalog/a/title'), { label: 'from this build' })
})

test('retrying a failed client index shares the next attempt between callers', async () => {
  let attempts = 0
  const load = createRscClientModuleLoader([{
    moduleId: 'catalog', buildId: 'a',
    async load() {
      if (++attempts === 1) throw new Error('artifact temporarily unavailable')
      return { clientModules: { counter: () => ({ label: 'recovered' }) } }
    },
  }])
  const reference = 'catalog/a/counter'
  await assert.rejects(load(reference), /temporarily unavailable/)
  const modules = await Promise.all([load(reference), load(reference)])
  assert.deepEqual(modules.map(module => module.label), ['recovered', 'recovered'])
  assert.equal(attempts, 2)
})
