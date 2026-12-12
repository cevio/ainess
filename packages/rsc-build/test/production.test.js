import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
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
  const files = manifest.files.filter(file => file.public && file.path.endsWith('.mjs'))
  const read = (/** @type {string} */ path) => readFile(join(outputDir, path), 'utf8')
  const scripts = await Promise.all(files.map(file => read(file.path)))
  const css = (await Promise.all((manifest.styles ?? []).map(read))).join('')
  const index = await read(browser)
  const load = async (/** @type {string} */ file, target = browser) => {
    const { clientModules } = await import(pathToFileURL(join(outputDir, target)).href)
    const reference = createHash('sha256').update(file).digest('hex').slice(0, 32)
    return clientModules[reference]()
  }
  return { js: scripts.join(''), css, index, scripts, load, ssr, browser }
}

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
  const { scripts, load, ssr } = await build(root, 'production', {
    main: { source: 'main.jsx' }, other: { source: 'other.jsx' },
  })
  for (const target of [undefined, ssr]) {
    const first = await load('first.js', target)
    const forward = await load('forward.js', target)
    checkNamespace(forward)
    assert.equal(forward, await load('forward.js', target))
    assert.equal(forward.Forward, first.default)
    assert.equal(forward.total, 0)
    first.increment()
    assert.equal(forward.total, 1)
    assert.equal(forward.Forward(), first.count)
  }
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
  const { scripts, load } = await build(root, 'production')
  const [left, right] = (await load('b.js')).default()
  assert.equal((await load('a.js')).default(), left)
  assert.equal((await load('c.js')).default(), right)
  assert.equal(scripts.length, 2, 'one index and one group including both helpers')
})
