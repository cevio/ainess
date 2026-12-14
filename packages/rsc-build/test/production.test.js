import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import nodeModule from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildRscModule } from '@ainess/rsc-build'
import { verifyRscArtifact } from '@ainess/rsc/artifact'

/** @param {import('node:test').TestContext} t @param {Record<string, string>} sources */
async function fixture(t, sources) {
  const root = await mkdtemp(join(tmpdir(), 'ainess-production-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await symlink(fileURLToPath(new URL('../node_modules/', import.meta.url)), join(root, 'node_modules'), 'junction')
  for (const [file, source] of Object.entries(sources)) await writeFile(join(root, file), source)
  return root
}

/** @param {string | undefined} mode */
function setMode(mode) {
  if (mode === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV')
  else Reflect.set(process.env, 'NODE_ENV', mode)
}

/** @param {object} namespace */
function checkNamespace(namespace) {
  assert.equal(Object.getPrototypeOf(namespace), null)
  assert.equal(Object.prototype.toString.call(namespace), '[object Module]')
  assert.equal(Object.isExtensible(namespace), false)
  for (const key of Object.keys(namespace)) assert.equal(Reflect.deleteProperty(namespace, key), false)
}

/**
 * @param {string} root
 * @param {string | undefined} mode
 * @param {import('@ainess/rsc-build').BuildRscModuleOptions['entries']} [entries]
 */
async function build(root, mode, entries = { main: { source: 'page.jsx' } }) {
  const previous = process.env.NODE_ENV
  const outputDir = join(root, mode ?? 'unset')
  let manifest
  try {
    setMode(mode)
    manifest = await buildRscModule({ root, outputDir, moduleId: 'cards', buildId: 'v1', entries })
  } finally {
    setMode(previous)
  }
  assert.deepEqual(await verifyRscArtifact(outputDir), manifest)
  const { browser, ssr } = manifest.targets
  assert.ok(browser && ssr)
  const files = manifest.files.filter(file => file.public && /\.m?js$/.test(file.path))
  assert.ok(files.every(file => file.path.endsWith('.js')))
  assert.ok(!manifest.files.some(file => file.public && file.path === 'browser/package.json'))
  const read = (/** @type {string} */ path) => readFile(join(outputDir, path), 'utf8')
  const scripts = await Promise.all(files.map(file => read(file.path)))
  const css = (await Promise.all((manifest.styles ?? []).map(read))).join('')
  const index = await read(browser)
  const load = async (/** @type {string} */ file, target = browser) => {
    const { clientModules } = await import(pathToFileURL(join(outputDir, target)).href)
    const reference = createHash('sha256').update(file).digest('hex').slice(0, 32)
    return clientModules[reference]()
  }
  return { js: scripts.join(''), css, index, scripts, load, ssr, browser, files }
}

test('browser .js modules remain importable from a CommonJS project', async t => {
  const root = await fixture(t, {
    'package.json': '{"type":"commonjs"}',
    'page.jsx': "import Card from './card.jsx'; export default () => <Card/>",
    'card.jsx': "'use client'; export default () => import('./detail.js')",
    'detail.js': "export const title = 'detail'",
  })
  for (const mode of ['development', 'production']) {
    const { load, browser } = await build(root, mode)
    assert.equal(browser, 'browser/index.js')
    assert.equal((await (await load('card.jsx')).default()).title, 'detail')
  }
})

/** @param {string} root @param {string} name @param {Record<string, string>} exports */
async function mapRuntime(root, name, exports) {
  const peer = join(root, 'production', 'browser', 'node_modules', name)
  await mkdir(peer, { recursive: true })
  await writeFile(join(peer, 'package.json'), JSON.stringify({ type: 'module', exports }))
  return peer
}

for (const [runtime, source] of [
  ['react', "import { createElement } from 'react'; export default () => createElement('span')"],
  ['react/jsx-runtime', 'export default () => <span/>'],
  ['react-dom', "import * as DOM from 'react-dom'; export default () => DOM"],
]) {
  test(`a conditional client cannot make ${runtime} mandatory for other clients`, async t => {
    const root = await fixture(t, {
      'page.jsx': `import A from './a.js'
        import B from './b.jsx'
        import C from './c.js'
        export default ({ input }) => <><A/>{input && <B/>}<C/></>`,
      'a.js': "'use client'; export const state = []; export default () => 'a'",
      'b.jsx': `'use client'; ${source}`,
      'c.js': "'use client'; export const state = []; export default () => 'c'",
    })
    const { load } = await build(root, 'production')
    const [name, path] = runtime.split('/')
    await mapRuntime(root, name, { [path ? './' + path : '.']: './unavailable.js' })
    assert.equal((await load('a.js')).default(), 'a')
    await assert.rejects(load('b.jsx'), /unavailable\.js/)
    assert.equal((await load('c.js')).default(), 'c')
  })
}

test('page bundles share native React and React DOM namespaces without eager evaluation', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      import D from './d.js'
      export default () => <><A/><B/><C/><D/></>`,
    'a.js': "'use client'; import * as R from 'react'; export const state = []; export default () => R",
    'b.js': "'use client'; import * as DOM from 'react-dom'; export const state = []; export default () => DOM",
    'c.js': "'use client'; globalThis.order.push('plain'); export default () => 1",
    'd.js': "'use client'; import { value } from 'react'; export const state = []; export default () => value",
  })
  const { load, scripts } = await build(root, 'production')
  const peer = await mapRuntime(root, 'react', { '.': './react.js' })
  const dom = await mapRuntime(root, 'react-dom', { '.': './dom.js' })
  await writeFile(join(dom, 'dom.js'), "globalThis.order.push('dom'); export const portal = true")
  await writeFile(join(peer, 'react.js'), `globalThis.order.push('react')
    export default { kind: 'default' }
    export let value = 1
    export function increment() { value++ }`)
  const order = trackOrder(t)
  assert.equal((await load('c.js')).default(), 1)
  assert.deepEqual(order, ['plain'])
  const react = (await load('a.js')).default()
  assert.equal(react, await import(pathToFileURL(join(peer, 'react.js')).href))
  assert.equal(react.default.kind, 'default')
  assert.deepEqual(order, ['plain', 'react'])
  const read = (await load('d.js')).default
  react.increment()
  assert.equal(read(), 2)
  const namespace = (await load('b.js')).default()
  assert.equal(namespace, await import(pathToFileURL(join(dom, 'dom.js')).href))
  assert.deepEqual(order, ['plain', 'react', 'dom'])
  assert.equal(scripts.length, 2, 'one browser index and one page bundle')
})

test('the order of named imports does not split otherwise identical runtime dependencies', async t => {
  const root = await fixture(t, {
    'page.jsx': "import A from './a.js'; import B from './b.js'; export default () => <><A/><B/></>",
    'a.js': "'use client'; import { x, y } from 'react-dom'; export default () => x + y",
    'b.js': "'use client'; import { y, x } from 'react-dom'; export default () => y + x",
  })
  const { scripts } = await build(root, 'production')
  assert.equal(scripts.length, 2)
})

test('pure clients sharing a runtime keep their own required exports', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      import D from './d.js'
      export default () => <><A/><B/><C/><D/></>`,
    'a.js': "'use client'; import * as DOM from 'react-dom'; export default () => DOM",
    'b.js': "'use client'; import { missing } from 'react-dom'; export default () => missing",
    'c.js': "'use client'; export const state = []; export default () => 1",
    'd.js': "'use client'; export const state = []; export default () => 2",
  })
  const { load, scripts } = await build(root, 'production')
  const dom = await mapRuntime(root, 'react-dom', { '.': './dom.js' })
  await writeFile(join(dom, 'dom.js'), 'export const portal = true')
  await assert.rejects(load('b.js'), { name: 'SyntaxError', message: /missing/ })
  assert.equal((await load('a.js')).default().portal, true)
  assert.equal(scripts.length, 2)
})

test('a client imported dynamically before its Flight reference is initialized exactly once', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      import D from './d.js'
      export default () => <><A/><B/><C/><D/></>`,
    'a.js': `'use client'
      import * as DOM from 'react-dom'
      globalThis.order.push('component')
      export default () => DOM`,
    'b.js': "'use client'; export default () => import('./a.js')",
    'c.js': "'use client'; export const state = []; export default () => 1",
    'd.js': "'use client'; export const state = []; export default () => 2",
  })
  const { load, scripts } = await build(root, 'production')
  const dom = await mapRuntime(root, 'react-dom', { '.': './dom.js' })
  await writeFile(join(dom, 'dom.js'), "globalThis.order.push('dom'); export const portal = true")
  const order = trackOrder(t)
  const open = (await load('b.js')).default
  assert.deepEqual(order, [])
  const component = await open()
  assert.equal(component.default().portal, true)
  assert.equal(component, await open())
  assert.equal(component.default, (await load('a.js')).default)
  assert.deepEqual(order, ['dom', 'component'])
  assert.ok(scripts.length <= 3)
})

test('a default runtime import keeps its native boundary without preventing other page groups', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      export default () => <><A/><B/><C/></>`,
    'a.js': "'use client'; import DOM, * as NS from 'react-dom'; export default () => DOM === NS.default",
    'b.js': "'use client'; export const state = []; export default () => 1",
    'c.js': "'use client'; export const state = []; export default () => 2",
  })
  const { load, scripts } = await build(root, 'production')
  const dom = await mapRuntime(root, 'react-dom', { '.': './dom.js' })
  await writeFile(join(dom, 'dom.js'), 'export default {}')
  assert.equal((await load('a.js')).default(), true)
  assert.equal(scripts.length, 3)
})

for (const consumer of ['dynamic', 'native']) {
  test(`a shared runtime dependency with a ${consumer} consumer leaves unrelated clients mergeable`, async t => {
    const root = await fixture(t, {
      'page.jsx': `import A from './a.js'
        import B from './b.js'
        import C from './c.js'
        import D from './d.js'
        import E from './e.js'
        export default () => <><A/><B/><C/><D/><E/></>`,
      'detail.js': "import * as DOM from 'react-dom'; export const read = () => DOM",
      'a.js': "'use client'; import { read } from './detail.js'; export default () => read()",
      'b.js': consumer === 'dynamic'
        ? "'use client'; export default async () => (await import('./detail.js')).read()"
        : "'use client'; import { read } from './detail.js'; import 'react-dom/client'; export default () => read()",
      'c.js': "'use client'; export const state = []; export default () => 1",
      'd.js': "'use client'; export const state = []; export default () => 2",
      'e.js': "'use client'; export const state = []; export default () => 3",
    })
    const { load, scripts } = await build(root, 'production')
    const dom = await mapRuntime(root, 'react-dom', { '.': './dom.js', './client': './client.js' })
    await writeFile(join(dom, 'dom.js'), 'export const portal = true')
    await writeFile(join(dom, 'client.js'), 'export {}')
    const namespace = await (await load('b.js')).default()
    assert.equal(namespace.portal, true)
    assert.equal((await load('a.js')).default(), namespace)
    assert.ok(scripts.length <= 5, `expected at most 5 files, got ${scripts.length}`)
  })
}

test('a missing runtime export rejects only the affected reference before its initializer', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.jsx'
      import B from './b.jsx'
      import C from './c.js'
      export default () => <><A/><B/><C/></>`,
    'a.jsx': "'use client'; globalThis.order.push('a'); export default () => <a/>",
    'b.jsx': "'use client'; globalThis.order.push('b'); export default () => <b>one<i/></b>",
    'c.js': "'use client'; export const state = []; export default () => 'c'",
  })
  const { load } = await build(root, 'production')
  const peer = await mapRuntime(root, 'react', { './jsx-runtime': './jsx.js' })
  await writeFile(join(peer, 'jsx.js'), 'export const jsx = type => type')
  const order = trackOrder(t)
  await assert.rejects(load('b.jsx'), { name: 'SyntaxError', message: /jsxs/ })
  assert.equal((await load('a.jsx')).default(), 'a')
  assert.deepEqual(order, ['a'])
})

test('external star re-exports keep their native namespace and initialization boundary', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      export default () => <><A/><B/><C/></>`,
    'a.js': "'use client'; export * from 'react'; export default () => 'a'",
    'b.js': "'use client'; export const b = []; export default () => 'b'",
    'c.js': "'use client'; export const c = []; export default () => 'c'",
  })
  const { load } = await build(root, 'production')
  const peer = await mapRuntime(root, 'react', { '.': './react.js' })
  await writeFile(join(peer, 'react.js'), "globalThis.order.push('react'); export const value = 1")
  const order = trackOrder(t)
  assert.equal((await load('b.js')).default(), 'b')
  assert.deepEqual(order, [])
  const module = await load('a.js')
  assert.equal(module.default(), 'a')
  assert.equal(module.value, 1)
  assert.deepEqual(order, ['react'])
})

test('a separate React entry follows JSX and local initializers in module order', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      export default () => <><A/><B/><C/></>`,
    'a.js': `'use client'
      import { jsx } from 'react/jsx-runtime'
      import { value } from './first.js'
      import { createElement } from 'react'
      export default () => createElement(jsx(value))`,
    'b.js': "'use client'; import { value } from './first.js'; export const b = []; export default () => value",
    'c.js': "'use client'; export const c = []; export default () => 'c'",
    'first.js': "globalThis.order.push('first'); export const value = 'x'",
  })
  const { load } = await build(root, 'production')
  const peer = await mapRuntime(root, 'react', { '.': './react.js', './jsx-runtime': './jsx.js' })
  await writeFile(join(peer, 'jsx.js'), "globalThis.order.push('jsx'); export const jsx = value => value")
  await writeFile(join(peer, 'react.js'), "globalThis.order.push('react'); export const createElement = value => value")
  const order = trackOrder(t)
  assert.equal((await load('a.js')).default(), 'x')
  assert.deepEqual(order, ['first', 'jsx', 'react'])
})

test('concurrent JSX clients share a runtime import and can retry a failed resolution', {
  skip: !nodeModule.registerHooks,
}, async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.jsx'
      import B from './b.jsx'
      import C from './c.jsx'
      export default () => <><A/><B/><C/></>`,
    'a.jsx': "'use client'; import './first.js'; globalThis.order.push('a'); export default () => <a/>",
    'b.jsx': "'use client'; globalThis.order.push('b'); export default () => <b/>",
    'c.jsx': "'use client'; globalThis.order.push('c'); export default () => <i/>",
    'other.jsx': "import D from './d.js'; export default () => <D/>",
    'd.js': "'use client'; import './first.js'; export default () => 'd'",
    'first.js': "globalThis.order.push('first')",
  })
  const { load } = await build(root, 'production', {
    main: { source: 'page.jsx' }, other: { source: 'other.jsx' },
  })
  const order = trackOrder(t)
  const unavailable = new Error('runtime unavailable')
  let calls = 0
  const hook = nodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'react/jsx-runtime' && ++calls === 1) throw unavailable
      return next(specifier, context)
    },
  })
  t.after(() => hook.deregister())
  const all = () => ['a.jsx', 'b.jsx', 'c.jsx'].map(file => load(file))
  await Promise.all(all().map(promise => assert.rejects(promise, error => error === unavailable)))
  assert.equal(calls, 1)
  assert.deepEqual(order, ['first'])
  const modules = await Promise.all(all())
  assert.deepEqual(modules.map(mod => mod.default().type), ['a', 'b', 'i'])
  assert.deepEqual(await Promise.all(all()), modules)
  assert.equal(calls, 2)
  assert.deepEqual(order.slice(1).sort(), ['a', 'b', 'c'])
})

test('references in one group share an import and can retry after a rejection', {
  skip: !nodeModule.registerHooks,
}, async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      export default () => <><A /><B /></>`,
    'a.js': "'use client'; export default () => 'a'",
    'b.js': "'use client'; export default () => 'b'",
  })
  const { browser } = await build(root, 'production')
  const url = pathToFileURL(await realpath(join(root, 'production', browser))).href
  /** @type {{ clientModules: Record<string, () => Promise<{ default(): string }>> }} */
  const { clientModules } = await import(url)
  const unavailable = new Error('group unavailable')
  let calls = 0
  let fail = true
  const hook = nodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url) {
        calls++
        if (fail) throw unavailable
      }
      return next(specifier, context)
    },
  })
  t.after(() => hook.deregister())
  const load = () => Object.values(clientModules).map(load => load())
  await Promise.all(load().map(promise => assert.rejects(promise, error => error === unavailable)))
  assert.equal(calls, 1)
  fail = false
  const modules = await Promise.all(load())
  assert.deepEqual(modules.map(m => m.default()).sort(), ['a', 'b'])
  const repeated = await Promise.all(load())
  assert.ok(repeated.every((mod, i) => mod === modules[i]))
  assert.equal(calls, 2)
})

test('production minifies browser code and CSS while preserving notices and SSR class names', async t => {
  const root = await fixture(t, {
    'page.jsx': `import Card from './card.js'
      import Badge from './badge.js'
      export default () => <><Card /><Badge /></>`,
    'card.js': `'use client'
      /*! @license card-client */
      import './global.css'
      import styles from './card.module.css'
      import { describe } from './shared.js'
      export default function Card(value) {
        const verboseCardDescription = describe(value)
        return [verboseCardDescription, styles.card, process.env.NODE_ENV]
      }
      export const expand = () => import('./panel.js')`,
    'badge.js': `'use client'
      import { describe } from './shared.js'
      export default function Badge(value) { return describe(value) }`,
    'shared.js': `export function describe(value) {
        const verboseSharedDescription = value.trim()
        return verboseSharedDescription.toUpperCase()
      }`,
    'panel.js': `export function open(value) {
        const verbosePanelDescription = value.toLowerCase()
        return verbosePanelDescription + '!'
      }`,
    'global.css': `/*! @license card-theme */
      .container { padding: 0px 0px 0px 0px; color: #ffffff; background-color: #000000; }`,
    'card.module.css': `.card { margin: 0px 0px 0px 0px; border: 1px solid #ffffff; display: block; }`,
  })
  const dev = await build(root, undefined)
  const custom = await build(root, 'test')
  const prod = await build(root, 'production')
  for (const [mode, output] of Object.entries({ development: dev, test: custom, production: prod })) {
    const { js, css, index, load, ssr } = output
    assert.equal(output.browser, 'browser/index.js')
    assert.doesNotMatch(js, /\.mjs\b/)
    assert.equal(ssr, 'ssr/index.mjs')
    t.diagnostic(`${mode}: JS ${Buffer.byteLength(js)} bytes (index ${Buffer.byteLength(index)}), ` +
      `CSS ${Buffer.byteLength(css)} bytes`)
    const card = await load('card.js')
    const value = card.default(' demo ')
    assert.deepEqual(value, (await load('card.js', ssr)).default(' demo '))
    assert.equal(value[0], 'DEMO')
    assert.equal(value[2], mode)
    assert.ok(css.includes('.' + value[1]))
    assert.equal((await card.expand()).open('PANEL'), 'panel!')
    assert.equal((await load('badge.js')).default(' badge '), 'BADGE')
    assert.match(js, /@license card-client/)
    assert.match(css, /@license card-theme/)
    if (mode !== 'production') {
      assert.match(js, /verboseCardDescription/)
      assert.match(css, /display: block/)
    }
  }
  assert.ok(Buffer.byteLength(prod.js) < Buffer.byteLength(custom.js))
  assert.ok(Buffer.byteLength(prod.js) < 1_000, 'retain the compact plan for a small pair of clients')
  assert.ok(Buffer.byteLength(prod.css) < Buffer.byteLength(dev.css))
  assert.doesNotMatch(prod.js, /verbose(Card|Shared|Panel)Description/)
  assert.doesNotMatch(prod.css, /display: block|padding: 0px/)
  assert.doesNotMatch(prod.index, /\s=>\s/)
})

test('CSS-only sharing and a pure re-export need no empty or forwarding browser scripts', async t => {
  const root = await fixture(t, {
    'page.jsx': `import First from './first.js'
      import Second from './second.js'
      import Forward from './forward.js'
      export default () => <><First /><Second /><Forward /></>`,
    'first.js': `'use client'
      import './shared.css'
      export const title = 'first'
      export default function Card() { return title }`,
    'second.js': `'use client'
      import './shared.css'
      export const title = 'second'
      export default function Card() { return title }`,
    'forward.js': "'use client'; export { default, title as heading } from './first.js'",
    'shared.css': '.shared { color: green }',
  })
  const { scripts, css, load, ssr } = await build(root, 'production')
  for (const target of [undefined, ssr]) {
    const first = await load('first.js', target)
    const second = await load('second.js', target)
    const forward = await load('forward.js', target)
    checkNamespace(first)
    assert.equal(first, await load('first.js', target))
    assert.deepEqual([first.default(), first.title], ['first', 'first'])
    assert.deepEqual([second.default(), second.title], ['second', 'second'])
    assert.deepEqual(Object.keys(forward).sort(), ['default', 'heading'])
    assert.equal(forward.default, first.default)
    assert.equal(forward.heading, first.title)
  }
  assert.match(css, /\.shared\b/)
  assert.ok(scripts.every(code => code.trim()))
  assert.ok(scripts.length <= 3, 'at most one index and two implementations')
})

test('two pages forwarding the same implementation share one file and preserve live aliases', async t => {
  const root = await fixture(t, {
    'main.jsx': "import First from './first.js'; export default () => <First />",
    'other.jsx': "import { Forward } from './forward.js'; export default () => <Forward />",
    'first.js': "'use client'; /*! @license first */ export { default, count, increment } from './counter.js'",
    'forward.js': "'use client'; /*! @license alias */ export { default as Forward, count as total } from './first.js'",
    'counter.js': `export let count = 0
      export function increment() { count++ }
      export default function First() { return count }`,
  })
  const { scripts, load, browser, ssr } = await build(root, 'production', {
    main: { source: 'main.jsx' }, other: { source: 'other.jsx' },
  })
  let imports = 0
  const observeImports = typeof nodeModule.registerHooks === 'function'
  if (observeImports) {
    const url = pathToFileURL(await realpath(join(root, 'production', browser))).href
    const hook = nodeModule.registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL === url) imports++
        return next(specifier, context)
      },
    })
    t.after(() => hook.deregister())
  }
  for (const target of [undefined, ssr]) {
    const [first, forward] = await Promise.all([load('first.js', target), load('forward.js', target)])
    checkNamespace(forward)
    assert.equal(forward, await load('forward.js', target))
    assert.equal(forward.Forward, first.default)
    assert.equal(forward.total, 0)
    first.increment()
    assert.equal(forward.total, 1)
    assert.equal(forward.Forward(), first.count)
  }
  if (observeImports) assert.equal(imports, 1)
  assert.equal(scripts.length, 2, 'one index and one implementation')
  assert.match(scripts.join(''), /@license first/)
  assert.match(scripts.join(''), /@license alias/)
})

test('namespace re-exports do not need a separate entry for a helper already loaded by the implementation', async t => {
  const forward = "'use client'; export * as api from './shared.js'; export { default } from './shared.js'"
  const root = await fixture(t, {
    'main.jsx': `import First from './first.js'
      import Title from './title.js'
      export default () => <><First /><Title /></>`,
    'other.jsx': "import Second from './second.js'; export default () => <Second />",
    'first.js': forward,
    'second.js': forward,
    'title.js': "'use client'; export default function Title() { return 'title' }",
    'shared.js': 'export let count = 0; export default function increment() { return ++count }',
  })
  const { scripts, load } = await build(root, 'production', {
    main: { source: 'main.jsx' }, other: { source: 'other.jsx' },
  })
  const [first, second] = await Promise.all([load('first.js'), load('second.js')])
  assert.equal(first.api, second.api)
  assert.equal(first.default, second.api.default)
  assert.equal(first.default(), 1)
  assert.equal(second.api.count, 1)
  assert.ok(scripts.length <= 4, 'only the index, title, shared implementation and its helper are needed')
})

test('a forwarder keeps a separate registration dependency until its first load', async t => {
  const root = await fixture(t, {
    'page.jsx': `import Plain from './plain.js'
      import Registered from './registered.js'
      import Another from './another.js'
      export default () => <><Plain /><Registered /><Another /></>`,
    'plain.js': "'use client'; export { default, events } from './shared.js'",
    'registered.js': "'use client'; export { default } from './shared.js'; import './register.js'",
    'another.js': "'use client'; import './register.js'; export default () => 'another'",
    'shared.js': "export const events = []; export default () => 'view'",
    'register.js': "import { events } from './shared.js'; events.push('registered')",
  })
  const { load } = await build(root, 'production')
  const plain = await load('plain.js')
  assert.deepEqual(plain.events, [])
  assert.equal((await load('registered.js')).default, plain.default)
  assert.deepEqual(plain.events, ['registered'])
  await load('another.js')
  assert.deepEqual(plain.events, ['registered'])
})

test('a server reference does not inline a pure dynamic import into its requesting client', async t => {
  const root = await fixture(t, {
    'page.jsx': `import Main from './main.js'
      import Panel from './panel.js'
      export default ({ input }) => input ? <Panel /> : <Main />`,
    'main.js': `'use client'
      export const open = () => import('./panel.js')
      export default function Main() { return 'immediate-view' }`,
    'panel.js': "'use client'; export default function Panel() { return 'deferred-view' }",
  })
  const { scripts, index, load } = await build(root, 'production')
  const requester = scripts.find(code => code.includes('immediate-view'))
  assert.ok(requester)
  assert.doesNotMatch(index + requester, /deferred-view/)
  const panel = await (await load('main.js')).open()
  assert.equal(panel.default(), 'deferred-view')
  assert.equal((await load('panel.js')).default, panel.default)
})

test('static registration and dynamic imports run once and only for requested client references', async t => {
  const root = await fixture(t, {
    'page.jsx': `import Main from './main.js'
      import Extra from './extra.js'
      import Panel from './panel.js'
      export default ({ input }) => input ? <><Extra /><Panel /></> : <Main />`,
    'main.js': `'use client'
      export { events } from './state.js'
      export const open = () => import('./panel.js')
      export default function Main() { return 'main' }`,
    'extra.js': `'use client'
      import './register.js'
      export default function Extra() { return 'extra' }`,
    'register.js': "import { events } from './state.js'; events.push('registered')",
    'state.js': "export const events = ['initialized']",
    'panel.js': `'use client'
      import { events } from './state.js'
      events.push('panel')
      export default function Panel() { return events }`,
  })
  const { load, ssr } = await build(root, 'production')
  for (const target of [undefined, ssr]) {
    const main = await load('main.js', target)
    assert.deepEqual(main.events, ['initialized'])
    const extra = await load('extra.js', target)
    assert.equal(extra.default(), 'extra')
    assert.deepEqual(main.events, ['initialized', 'registered'])
    const panel = await main.open()
    assert.equal(panel.default(), main.events)
    assert.equal((await load('panel.js', target)).default, panel.default)
    assert.equal((await load('extra.js', target)).default, extra.default)
    assert.deepEqual(main.events, ['initialized', 'registered', 'panel'])
  }
})

test('a lazy stylesheet has no empty script and a lazy registration still executes once', async t => {
  const root = await fixture(t, {
    'page.jsx': "import Main from './main.js'; export default () => <Main/>",
    'main.js': `'use client'
      export default function Main() { return 'main' }
      export const events = []
      export const styles = () => import('./styles.js')
      export const licensed = () => import('./licensed.js')
      export const enable = () => import('./enable.js')`,
    'styles.js': "import './theme.css'",
    'licensed.js': "/*! @license Theme */ import './theme.css'",
    'theme.css': '.lazy-theme { color: navy }',
    'enable.js': "import { events } from './main.js'; events.push('enabled')",
  })
  const { css, scripts, index, load } = await build(root, 'production')
  const main = await load('main.js')
  assert.match(index, /@license Theme/)
  assert.ok(!scripts.some(script => script.trim() === '/*! @license Theme */'))
  const licensed = await main.licensed()
  checkNamespace(licensed)
  const styles = await main.styles()
  checkNamespace(styles)
  assert.notEqual(licensed, styles)
  assert.deepEqual(Object.keys(styles), [])
  assert.equal(await main.styles(), styles)
  assert.match(css, /\.lazy-theme/)
  assert.deepEqual(main.events, [])
  await main.enable()
  await main.enable()
  assert.deepEqual(main.events, ['enabled'])
  assert.ok(scripts.every(script => script.length > 0))
})

test('two page exports from the same server file do not merge unrelated clients', async t => {
  const root = await fixture(t, {
    'pages.jsx': `import Card from './card.js'
      import Badge from './badge.js'
      export const A = () => <Card />
      export const B = () => <Badge />`,
    'card.js': "'use client'; export default function Card() { return 'card-only' }",
    'badge.js': "'use client'; export default function Badge() { return 'badge-only' }",
  })
  const { scripts } = await build(root, 'production', {
    a: { source: 'pages.jsx', exportName: 'A' }, b: { source: 'pages.jsx', exportName: 'B' },
  })
  assert.equal(scripts.filter(script => /card-only|badge-only/.test(script)).length, 2)
})

test('a server dynamic import of a client does not download a second page with it', async t => {
  const root = await fixture(t, {
    'main.jsx': `export default async function Main() {
      const { default: Card } = await import('./card.js')
      return <Card />
    }`,
    'other.jsx': `import Card from './card.js'
      import Badge from './badge.js'
      export default () => <><Card /><Badge /></>`,
    'card.js': "'use client'; export default function Card() { return 'shared-card' }",
    'badge.js': "'use client'; export default function Badge() { return 'other-badge' }",
  })
  const { scripts } = await build(root, 'production', {
    main: { source: 'main.jsx' }, other: { source: 'other.jsx' },
  })
  assert.equal(scripts.filter(script => /shared-card|other-badge/.test(script)).length, 2)
})

test('a client forwarding a lazy implementation cannot pull it into the initial group', async t => {
  const root = await fixture(t, {
    'page.jsx': `import Main from './main.js'
      import Panel from './panel.js'
      export default ({ input }) => input ? <Panel /> : <Main />`,
    'main.js': `'use client'
      export const open = () => import('./lazy.js')
      export default function Main() { return 'immediate-view' }`,
    'panel.js': "'use client'; export { default } from './lazy.js'",
    'lazy.js': "export default function Panel() { return 'deferred-view' }",
  })
  const { scripts, load } = await build(root, 'production')
  const requester = scripts.find(code => code.includes('immediate-view'))
  assert.ok(requester)
  assert.doesNotMatch(requester, /deferred-view|import\s*[{*"']/)
  const main = await load('main.js')
  const panel = await main.open()
  checkNamespace(panel)
  assert.equal(panel, await main.open())
  assert.equal(panel.default(), 'deferred-view')
  assert.equal((await load('panel.js')).default, panel.default)
})

test('same-page subsets can share small helpers without a file per helper', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      export default () => <><A /><B /><C /></>`,
    'a.js': "'use client'; import { left } from './left.js'; export default () => left",
    'b.js': `'use client'
      import { left } from './left.js'
      import { right } from './right.js'
      export default () => [left, right]`,
    'c.js': "'use client'; import { right } from './right.js'; export default () => right",
    'left.js': "export const left = () => 'left'",
    'right.js': "export const right = () => 'right'",
  })
  const { scripts, load, files, browser } = await build(root, 'production')
  const file = files.find(file => file.path !== browser)
  assert.ok(file)
  const { default: group } = await import(pathToFileURL(join(root, 'production', file.path)).href)
  assert.ok(Object.isFrozen(group))
  group.forEach(checkNamespace)
  const [left, right] = (await load('b.js')).default()
  assert.equal((await load('a.js')).default(), left)
  assert.equal((await load('c.js')).default(), right)
  assert.equal(scripts.length, 2, 'one index and one group including both helpers')
})

test('an implementation file can defer independent initializers and keep live exports', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      export default ({ input }) => <><A/>{input && <B/>}<C/></>`,
    'state.js': "export const events = ['start']; export let value = 0; export function change() { value++ }",
    'a.js': `'use client'
      import { events } from './state.js'
      events.push('a')
      export { events, value } from './state.js'
      export default () => events`,
    'b.js': `'use client'
      import { events } from './state.js'
      events.push('b')
      export { change } from './state.js'
      export default () => events`,
    'c.js': `'use client'
      import { events } from './state.js'
      events.push('c')
      export default () => events`,
  })
  const { load, scripts } = await build(root, 'production')
  const a = await load('a.js')
  checkNamespace(a)
  assert.deepEqual(a.events, ['start', 'a'])
  const c = await load('c.js')
  assert.equal(c.default(), a.events)
  assert.deepEqual(c.default(), ['start', 'a', 'c'])
  const [b, again] = await Promise.all([load('b.js'), load('b.js')])
  assert.equal(b, again)
  b.change()
  assert.equal(a.value, 1)
  assert.deepEqual(b.default(), ['start', 'a', 'c', 'b'])
  assert.equal(scripts.length, 2, 'only the index and one implementation are needed')
})

/** @param {import('node:test').TestContext} t */
function trackOrder(t) {
  /** @type {string[]} */
  const order = []
  Reflect.set(globalThis, 'order', order)
  t.after(() => { Reflect.deleteProperty(globalThis, 'order') })
  return order
}

test('an external module still runs after the local dependency it follows', async t => {
  const root = await fixture(t, {
    'main.jsx': "import A from './A.js'; export default () => <A/>",
    'other.jsx': "import B from './B.js'; import C from './C.js'; export default () => <><B/><C/></>",
    'first.js': "globalThis.order.push('first'); export const value = 'a'",
    'A.js': `'use client'
      import { value } from './first.js'
      import 'react-dom/client'
      export default () => value`,
    'B.js': "'use client'; import { value } from './first.js'; export const b = []; export default () => value",
    'C.js': "'use client'; import { value } from './first.js'; export const c = []; export default () => value",
  })
  const { load } = await build(root, 'production', {
    main: { source: 'main.jsx' }, other: { source: 'other.jsx' },
  })
  const peer = await mapRuntime(root, 'react-dom', { './client': './client.js' })
  await writeFile(join(peer, 'client.js'), "globalThis.order.push('external')")
  const order = trackOrder(t)
  assert.equal((await load('A.js')).default(), 'a')
  assert.deepEqual(order, ['first', 'external'])
})

for (const route of ['same', 'other', 'lazy']) {
  test(`a separately mapped JSX runtime follows earlier local effects (${route} page)`, async t => {
    const jsx = `import { value } from './first.js'
      export default () => <i>{value}</i>`
    const root = await fixture(t, {
      'main.jsx': route === 'same'
        ? "import A from './A.jsx'; import B from './B.jsx'; export default () => <><A/><B/></>"
        : "import A from './A.jsx'; export default () => <A/>",
      'other.jsx': route === 'same'
        ? "import C from './C.js'; export default () => <C/>"
        : "import B from './B.jsx'; import C from './C.js'; export default () => <><B/><C/></>",
      'first.js': "globalThis.order.push('first'); export const value = 'a'",
      'A.jsx': route === 'lazy'
        ? "'use client'; export default async () => (await import('./detail.jsx')).default()"
        : "'use client'; " + jsx,
      'detail.jsx': jsx,
      'B.jsx': route === 'same'
        ? "'use client'; export const b = []; export default () => <b/>"
        : "'use client'; import { value } from './first.js'; export const b = []; export default () => value",
      'C.js': "'use client'; import { value } from './first.js'; export const c = []; export default () => value",
    })
    const { load } = await build(root, 'production', {
      main: { source: 'main.jsx' }, other: { source: 'other.jsx' },
    })
    const peer = await mapRuntime(root, 'react', { './jsx-runtime': './jsx.js' })
    await writeFile(join(peer, 'jsx.js'), "globalThis.order.push('jsx'); export const jsx = (_, props) => props")
    const order = trackOrder(t)
    assert.equal((await (await load('A.jsx')).default()).children, 'a')
    assert.deepEqual(order, ['first', 'jsx'])
  })
}

test('a page bundle retains the order of partially shared initializers', async t => {
  const client = `'use client'
    import { v0 } from './dep0.js'
    import { v1 } from './dep1.js'
    import { v2 } from './dep2.js'
    export default () => [v0, v1, v2].join('')`
  const root = await fixture(t, {
    'page.jsx': `import D from './D.js'
      import E from './E.js'
      import F from './F.js'
      export default () => <><D/><E/><F/></>`,
    'D.js': client,
    'E.js': "'use client'; import { v0 } from './dep0.js'; export default () => v0",
    'F.js': client,
    'dep0.js': "globalThis.order.push('0'); export const v0 = '0'",
    'dep1.js': "globalThis.order.push('1'); export const v1 = '1'",
    'dep2.js': "globalThis.order.push('2'); export const v2 = '2'",
  })
  const { load } = await build(root, 'production')
  const order = trackOrder(t)
  assert.equal((await load('D.js')).default(), '012')
  assert.deepEqual(order, ['0', '1', '2'])
})

for (const lazy of [false, true]) {
  test(`page grouping preserves static dependency order across ${lazy ? 'dynamic' : 'static'} consumers`, async t => {
    const root = await fixture(t, {
      'main.jsx': "import A from './A.js'; export default () => <A/>",
      'other.jsx': "import B from './B.js'; import C from './C.js'; export default () => <><B/><C/></>",
      'last.jsx': "import P from './P.js'; export default () => <P/>",
      'first.js': "globalThis.order.push('first'); export const first = 'first'",
      'second.js': "globalThis.order.push('second'); export const second = 'second'",
      'A.js': `'use client'
        import { first } from './first.js'
        import { second } from './second.js'
        export default () => first + second`,
      'B.js': `'use client'
        ${lazy ? "export const open = () => import('./first.js')" : "import { first } from './first.js'"}
        globalThis.order.push('B')
        export default () => ${lazy ? "'b'" : 'first'}`,
      'C.js': `'use client'
        ${lazy ? '' : "import { first } from './first.js'"}
        globalThis.order.push('C')
        export default () => ${lazy ? "'c'" : 'first'}`,
      'P.js': `'use client'
        import { second } from './second.js'
        ${lazy ? "export const open = () => import('./second.js')" : ''}
        globalThis.order.push('P')
        export default () => second`,
    })
    const { load } = await build(root, 'production', {
      main: { source: 'main.jsx' }, other: { source: 'other.jsx' }, last: { source: 'last.jsx' },
    })
    const order = trackOrder(t)
    assert.equal((await load('A.js')).default(), 'firstsecond')
    assert.deepEqual(order, ['first', 'second'])
    await load('C.js')
    assert.deepEqual(order, ['first', 'second', 'C'])
  })
}

test('top-level await keeps its own evaluation boundary alongside synchronous clients', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      export default () => <><A/><B/><C/></>`,
    'state.js': 'export const events = []',
    'a.js': "'use client'; import { events } from './state.js'; events.push('a'); export default () => events",
    'b.js': `'use client'
      import { events } from './state.js'
      events.push(await Promise.resolve('b'))
      export default () => events`,
    'c.js': "'use client'; import { events } from './state.js'; events.push('c'); export default () => events",
  })
  const { load } = await build(root, 'production')
  const a = await load('a.js')
  assert.deepEqual(a.default(), ['a'])
  assert.deepEqual((await load('c.js')).default(), ['a', 'c'])
  assert.deepEqual((await load('b.js')).default(), ['a', 'c', 'b'])
})

test('a dynamic detail can reuse the page singleton without fragmenting the entire page', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      export default () => <><A/><B/><C/></>`,
    'state.js': 'export const log = []',
    'a.js': `'use client'
      import { log } from './state.js'
      log.push('a')
      export const open = () => import('./detail.js')
      export default () => log`,
    'b.js': "'use client'; import { log } from './state.js'; log.push('b'); export default () => log",
    'c.js': "'use client'; import { log } from './state.js'; log.push('c'); export default () => log",
    'detail.js': "import { log } from './state.js'; log.push('deferred detail'); export { log }",
  })
  const { scripts, load } = await build(root, 'production')
  const a = await load('a.js')
  await load('b.js')
  await load('c.js')
  assert.deepEqual(a.default(), ['a', 'b', 'c'])
  assert.equal((await a.open()).log, a.default())
  assert.deepEqual(a.default(), ['a', 'b', 'c', 'deferred detail'])
  assert.equal(scripts.filter(script => script.includes('deferred detail')).length, 1)
  assert.ok(scripts.length <= 4, 'index, page, shared state and detail')
})

test('page chunks do not leave a dangling helper import for a lazy stylesheet', async t => {
  const root = await fixture(t, {
    'page.jsx': `import A from './a.js'
      import B from './b.js'
      import C from './c.js'
      export default () => <><A/><B/><C/></>`,
    'a.js': `'use client'
      export const open = () => import('./theme.js')
      export default () => 'a'`,
    'b.js': "'use client'; export const state = []; export default () => state",
    'c.js': "'use client'; export const state = new Set(); export default () => state",
    'theme.js': "import './theme.css'",
    'theme.css': 'main { color: green }',
  })
  const { scripts, load } = await build(root, 'production')
  const theme = await (await load('a.js')).open()
  assert.deepEqual(Object.keys(theme), [])
  assert.equal(scripts.length, 2, 'a CSS-only lazy import needs no script')
})
