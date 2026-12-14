import assert from 'node:assert/strict'
import files, { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildRscModule } from '@ainess/rsc-build'
import { verifyRscArtifact } from '@ainess/rsc/artifact'

const root = fileURLToPath(new URL('./fixtures/module/', import.meta.url))

test('cancelling an esbuild source read rejects with the original reason and removes staging', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const source = await realpath(join(root, 'page.jsx'))
  const cancellation = new AbortController()
  const reason = new Error('cancelled while esbuild read the RSC source')
  const original = files.readFile
  const mock = t.mock.method(files, 'readFile', (/** @type {Parameters<typeof files.readFile>} */ ...args) => {
    if (args[0] === source) cancellation.abort(reason)
    return Reflect.apply(original, files, args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  await assert.rejects(buildRscModule({
    root, outputDir: join(directory, 'result'), moduleId: 'catalog', buildId: 'cancelled',
    entries: { page: { source } }, signal: cancellation.signal,
  }), error => error === reason)
  assert.deepEqual(await readdir(directory), [])
})

test('cancelling browser compilation and SSR output writing reports one caller reason', { timeout: 5_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const dependencies = join(directory, 'node_modules')
  const conditional = join(dependencies, 'conditional-preview')
  await files.mkdir(conditional, { recursive: true })
  const packageModules = new URL('../node_modules/', import.meta.url)
  await Promise.all(['react', 'react-dom', 'react-server-dom-webpack'].map(name =>
    symlink(fileURLToPath(new URL(name, packageModules)), join(dependencies, name), 'junction')))
  const css = join(conditional, 'preview.module.css')
  await Promise.all([
    writeFile(join(directory, 'page.jsx'), 'import Client from "./client.jsx"; export default () => <Client />'),
    writeFile(join(directory, 'client.jsx'), `'use client'; import label from 'conditional-preview';
      export default () => <span>{label}</span>`),
    writeFile(join(conditional, 'package.json'), JSON.stringify({
      type: 'module', exports: { browser: './browser.js', default: './ssr.js' },
    })),
    writeFile(join(conditional, 'browser.js'), 'import style from "./preview.module.css"; export default style.preview'),
    writeFile(join(conditional, 'ssr.js'), 'export default "SSR preview"'),
    writeFile(css, '.preview { color: red }'),
  ])
  const cssPath = await realpath(css)
  const caller = new AbortController()
  const reason = new Error('cancel both targets')
  let entered = 0
  let release = () => {}
  const pending = new Promise(resolve => { release = () => resolve(undefined) })
  async function arrive() {
    if (++entered === 2) {
      caller.abort(reason)
      release()
    }
    await pending
  }
  const { readFile: originalRead, writeFile: originalWrite } = files
  const read = t.mock.method(files, 'readFile', async (/** @type {Parameters<typeof files.readFile>} */ ...args) => {
    if (args[0] === cssPath) await arrive()
    return Reflect.apply(originalRead, files, args)
  })
  const write = t.mock.method(files, 'writeFile', async (/** @type {Parameters<typeof files.writeFile>} */ ...args) => {
    if (typeof args[0] === 'string' && args[0].includes(`${sep}ssr${sep}`)) await arrive()
    return Reflect.apply(originalWrite, files, args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    release()
    read.mock.restore()
    write.mock.restore()
    syncBuiltinESMExports()
  })
  await assert.rejects(buildRscModule({
    root: directory, outputDir: join(directory, 'result'), moduleId: 'catalog', buildId: 'both',
    entries: { page: { source: 'page.jsx' } }, signal: caller.signal,
  }), error => error === reason)
  assert.equal(entered, 2)
  assert.deepEqual((await readdir(directory)).sort(), ['client.jsx', 'node_modules', 'page.jsx'])
})

test('an esbuild failure preserves independent diagnostics alongside a cancelled plugin', async () => {
  const { buildWithSignal } = await import('@ainess/rsc-build/esbuild')
  const cancellation = new AbortController()
  const reason = new Error('cancelled plugin work')
  const failure = new Error('independent plugin failed')
  await assert.rejects(buildWithSignal({
    stdin: { contents: 'import "cancelled"; import "failed"' },
    bundle: true, write: false, logLevel: 'silent',
    plugins: [{ name: 'mixed-diagnostics', setup(build) {
      build.onResolve({ filter: /.*/ }, ({ path }) => ({ path, namespace: 'test' }))
      build.onLoad({ filter: /.*/, namespace: 'test' }, ({ path }) => {
        if (path === 'failed') throw failure
        cancellation.abort(reason)
        throw reason
      })
    } }],
  }, cancellation.signal), error => {
    assert.ok(error instanceof Error && 'errors' in error && Array.isArray(error.errors))
    assert.deepEqual(new Set(error.errors.map(({ detail }) => detail)), new Set([reason, failure]))
    return true
  })
})

test('builds named entries with independent SSR and browser references for use client exports', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const outputDir = join(directory, 'result')
  const manifest = await buildRscModule({
    root,
    outputDir,
    moduleId: 'catalog',
    buildId: 'first',
    entries: {
      listing: { source: './page.jsx' },
      total: { source: './summary.jsx', exportName: 'Summary' },
    },
  })

  assert.deepEqual(await verifyRscArtifact(outputDir), manifest)
  assert.deepEqual(manifest.entries, ['listing', 'total'])
  assert.ok(manifest.targets.ssr)
  assert.equal(manifest.targets.browser, 'browser/index.js')
  const code = await readFile(join(outputDir, manifest.targets.server), 'utf8')
  assert.match(code, /registerClientReference/)
  assert.doesNotMatch(code, /client button label/)
  assert.ok(manifest.files.some((file) => file.public && file.path.endsWith('.css')))
})

test('a browser shared-module list matches exact imports and leaves standalone and SSR imports intact', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ainess-rsc-browser-shared-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(root, 'node_modules'), 'junction')
  await writeFile(join(root, 'page.jsx'), 'import Client from "./client.jsx"; export default () => <Client />')
  await writeFile(join(root, 'client.jsx'), `'use client'
    import { renderToReadableStream } from 'react-dom/server.browser'
    export default function Client() { return <button onClick={() => void renderToReadableStream(<p>Preview</p>)} /> }`)
  const options = { root, moduleId: 'preview', entries: { preview: { source: 'page.jsx' } } }
  const explicit = ['react', 'react-dom', 'react/jsx-runtime']
  for (const buildId of ['standalone', 'shared']) {
    const outputDir = join(root, buildId)
    const manifest = await buildRscModule({
      ...options, outputDir, buildId, ...(buildId === 'shared' && { browserSharedModules: explicit }),
    })
    const bundles = await Promise.all(['browser/', 'ssr/'].map(async prefix => {
      const modules = manifest.files.filter(({ path }) => path.startsWith(prefix) && /\.m?js$/.test(path))
      return (await Promise.all(modules.map(({ path }) => readFile(join(outputDir, path), 'utf8')))).join('\n')
    }))
    const [browser, ssr] = bundles
    const serverImport = /from\s*["']react-dom\/server\.browser["']/
    assert.match(ssr, serverImport)
    assert.match(browser, /from\s*["']react\/jsx-runtime["']/)
    if (buildId === 'standalone') assert.match(browser, serverImport)
    else {
      assert.doesNotMatch(browser, serverImport)
      assert.match(browser, /from\s*["']react["']/)
      assert.match(browser, /from\s*["']react-dom["']/)
    }
  }
})

test('CommonJS receives shared ESM namespaces and explicit module.exports values', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'ainess-rsc-shared-namespace-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(workspace, 'node_modules'), 'junction')
  const root = join(workspace, 'app')
  const name = 'shared-browser-fixture'
  const peer = 'node_modules/' + name
  await files.mkdir(join(root, peer), { recursive: true })
  const sources = {
    [peer + '/package.json']: JSON.stringify({ name, type: 'module', exports: {
      '.': './mixed.mjs', './false': './false.mjs', './undefined': './undefined.mjs',
    } }),
    [peer + '/mixed.mjs']: 'export default "default"; export const named = "named"',
    [peer + '/false.mjs']: 'export default "default"; const value = false; export { value as "module.exports" }',
    [peer + '/undefined.mjs']: 'export default "default"; const value = undefined; export { value as "module.exports" }',
    'page.jsx': 'import Client from "./client.js"; export default () => <Client />',
    'client.js': `'use client'
      import * as namespace from '${name}'
      export { namespace }
      export { default as common } from './bridge.cjs'
      export default function Client() { return null }`,
    'bridge.cjs': `module.exports = [require('${name}'), require('${name}/false'), require('${name}/undefined')]`,
  }
  await Promise.all(Object.entries(sources).map(([file, contents]) => writeFile(join(root, file), contents)))
  const outputDir = join(root, 'result')
  const manifest = await buildRscModule({
    root, outputDir, moduleId: 'fixture', buildId: 'one', entries: { preview: { source: 'page.jsx' } },
    browserSharedModules: [name, name + '/false', name + '/undefined'],
  })
  assert.ok(manifest.targets.browser)
  const { clientModules } = await import(pathToFileURL(join(outputDir, manifest.targets.browser)).href)
  /** @type {Record<string, () => Promise<{ namespace: { default: string, named: string }, common: unknown[] }>>} */
  const modules = clientModules
  const [load] = Object.values(modules)
  assert.ok(load)
  const { namespace, common } = await load()
  assert.equal(common[0], namespace)
  assert.equal(namespace.default, 'default')
  assert.equal(namespace.named, 'named')
  assert.deepEqual(common.slice(1), [false, undefined])
})

test('builds a pure server module without generating client targets', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const outputDir = join(directory, 'result')
  const manifest = await buildRscModule({
    root,
    outputDir,
    moduleId: 'totals',
    buildId: 'first',
    entries: { total: { source: './summary.jsx', exportName: 'Summary' } },
  })
  assert.deepEqual(await verifyRscArtifact(outputDir), manifest)
  assert.deepEqual(manifest.targets, { server: 'server.mjs' })
  assert.deepEqual(manifest.styles, [])
})

test('requires a server-owned entry before supplying a private render context', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await assert.rejects(buildRscModule({
    root,
    outputDir: join(directory, 'result'),
    moduleId: 'catalog',
    buildId: 'first',
    entries: { listing: { source: './client.jsx', exportName: 'Counter' } },
  }), /entry.*server component/i)
})
