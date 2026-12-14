import assert from 'node:assert/strict'
import files, { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { openRscArtifact } from '@ainess/rsc/artifact'
import { startRscArtifactWorker } from '@ainess/rsc/worker'
import { rscClient } from '@ainess/rsc-client'
import { buildWeb } from '@ainess/rsc-site-build'

const localRequire = createRequire(import.meta.url)
const webRuntime = localRequire.resolve('@ainess/rsc-client')
const runtimeRequire = createRequire(webRuntime)

/**
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string>} files
 */
async function project(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'ainess-web-builder-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dependencies = join(root, 'node_modules')
  await mkdir(join(dependencies, '@ainess'), { recursive: true })
  await Promise.all([
    symlink(dirname(dirname(webRuntime)), join(dependencies, '@ainess/rsc-client'), 'junction'),
    ...['http', 'rsc'].map(name => symlink(dirname(dirname(localRequire.resolve('@ainess/' + name))),
      join(dependencies, '@ainess', name), 'junction')),
    ...['react', 'react-dom', 'react-server-dom-webpack'].map(name =>
      symlink(dirname(runtimeRequire.resolve(name + '/package.json')), join(dependencies, name), 'junction')),
  ])
  for (const [file, contents] of Object.entries(files)) {
    const target = join(root, file)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, contents)
  }
  const outputDir = join(root, 'published')
  return { root, outputDir, moduleId: 'shop', buildId: 'one', layout: 'site/layout.tsx' }
}

test('build registers imported controller JSX by file route without evaluating controller or page modules', async t => {
  const controller = `import { renderPage as show } from '@ainess/rsc-client'
    import { Detail as Page } from '../../pages/Detail.js'
    if (process.env.NODE_ENV) throw new Error('controller import must happen at runtime')
    export default () => ({
      method: 'GET', middlewares: [(request) => show(request, <Page title={request.params.id} />)],
    })`
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../pages/Home.js'
      export default () => ({ method: 'GET', middlewares: [request => renderPage(request, <Home />)] })`,
    'src/controllers/products/[id].controller.tsx': controller,
    'src/controllers/(catalog)/items/[id].controller.tsx': controller.replace('../../pages', '../../../pages'),
    'src/pages/Home.tsx': 'export default function Home() { return <h1>Home</h1> }',
    'src/pages/Detail.tsx': `if (process.env.NODE_ENV) throw new Error('page import must happen at runtime')
      export function Detail({title}: {title: string}) { return <h1>{title}</h1> }`,
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
    'public/img/picture.svg': '<svg xmlns="http://www.w3.org/2000/svg" />',
  })
  const manifest = await buildWeb(options)
  const paths = new Map(manifest.pages.map(page => [page.path, page.entryId]))
  assert.deepEqual([...paths.keys()].sort(), ['/', '/items/:id', '/products/:id'])
  assert.equal(paths.get('/items/:id'), paths.get('/products/:id'))
  assert.notEqual(paths.get('/'), paths.get('/products/:id'))
  assert.deepEqual(manifest.build, { moduleId: 'shop', buildId: 'one' })
  assert.deepEqual(manifest.publicAssets, ['img/picture.svg'])
  assert.deepEqual(JSON.parse(await readFile(join(options.outputDir, 'web-manifest.json'), 'utf8')), manifest)
  assert.equal(await readFile(join(options.outputDir, 'public/img/picture.svg'), 'utf8'),
    '<svg xmlns="http://www.w3.org/2000/svg" />')
  assert.ok(manifest.clientAssets.includes('client/site.js'))
  assert.ok(manifest.clientAssets.includes('client/react-compiler-runtime.js'))
  assert.equal(manifest.importMap.imports['react/compiler-runtime'], `${manifest.assetBase}/client/react-compiler-runtime.js`)
  assert.ok(manifest.clientEntry.startsWith('/_ainess/web/shop/one/'))
  const emitted = await readFile(join(options.outputDir, 'controllers/products/[id].controller.js'), 'utf8')
  assert.match(emitted, /request.params.id/)
  assert.doesNotMatch(emitted, /page import must happen at runtime/)
  assert.match(emitted, new RegExp(String(paths.get('/products/:id'))))
  const rsc = JSON.parse(await readFile(join(options.outputDir, 'rsc/rsc-manifest.json'), 'utf8'))
  assert.deepEqual([...rsc.entries].sort(), [...new Set(paths.values())].sort())
  assert.ok(!(await readdir(options.outputDir)).includes('.entries'))
})

test('shared Controller middleware publishes pages for static and lazy callers', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../Home.js'
      export default () => ({ method: 'GET', middlewares: [request => renderPage(request, <Home />)] })`,
    'src/controllers/eager.controller.ts': `import { page } from '../shared/middleware.js'
      export default () => ({ method: 'GET', middlewares: [page] })`,
    'src/controllers/(duplicate)/eager.controller.ts': `import { page } from '../../shared/middleware.js'
      export default () => ({ method: 'POST', middlewares: [page] })`,
    'src/controllers/lazy.controller.ts': `export default () => ({ method: 'GET', middlewares: [async (request, next) => {
      const { page } = await import('../shared/middleware.js')
      return page(request, next)
    }] })`,
    'src/controllers/computed.controller.ts': `export default () => ({ method: 'GET', middlewares: [async (request, next) => {
      const { page } = await import('../shared/choices/' + request.query.name + '.js')
      return page(request, next)
    }] })`,
    'src/controllers/health.controller.ts': `export default () => ({ method: 'GET', middlewares: [request => {
      request.body = 'healthy'
    }] })`,
    'src/shared/middleware.ts': `export { page } from './renderer.js'`,
    'src/shared/choices/main.js': `export { page } from '../renderer.js'`,
    'src/shared/renderer.tsx': `import { defineController } from '@ainess/http'
      import { renderPage } from '@ainess/rsc-client'
      import Shared from '../Shared.js'
      export const page = defineController(request => renderPage(request, <Shared route={request.path} />))`,
    'src/shared/unrelated.tsx': `import { renderPage } from '@ainess/rsc-client'
      export const unused = request => renderPage(request, <p />)`,
    'src/Home.tsx': 'export default function Home() { return <h1>Home</h1> }',
    'src/Shared.tsx': 'export default function Shared({ route }) { return <h1>{route}</h1> }',
    'site/layout.tsx': 'export default function Layout({ children }) { return <main>{children}</main> }',
  })
  const manifest = await buildWeb(options)
  const app = await defineApp({
    plugins: [use(http), use(rscClient({ directory: options.outputDir }))],
    entries: [use(httpListener, { host: '127.0.0.1', port: 0 })],
  }).start()
  t.after(() => app.stop())
  const address = app.ctx.http.address()
  assert.ok(address)
  const paths = ['/', '/eager', '/lazy', '/health', '/computed?name=main']
  const origin = `http://127.0.0.1:${address.port}`
  const responses = await Promise.all([
    ...paths.map(path => fetch(origin + path)), fetch(origin + '/eager', { method: 'POST' }),
  ])
  const bodies = await Promise.all(responses.map(response => response.text()))
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200, 200, 200])
  assert.match(bodies[0], /<h1>Home<\/h1>/)
  assert.match(bodies[1], /<h1>\/eager<\/h1>/)
  assert.match(bodies[2], /<h1>\/lazy<\/h1>/)
  assert.equal(bodies[3], 'healthy')
  assert.match(bodies[4], /<h1>\/computed<\/h1>/)
  assert.match(bodies[5], /<h1>\/eager<\/h1>/)
  const pages = new Map(manifest.pages.map(page => [page.path, page.entryId]))
  assert.equal(manifest.pages.length, 4)
  assert.deepEqual([...pages.keys()].sort(), ['/', '/computed', '/eager', '/lazy'])
  assert.equal(pages.get('/eager'), pages.get('/lazy'))
  assert.equal(pages.get('/eager'), pages.get('/computed'))
  assert.notEqual(pages.get('/'), pages.get('/eager'))
  const rebuilt = await buildWeb({ ...options, outputDir: join(options.root, 'rebuilt') })
  assert.deepEqual(rebuilt.pages, manifest.pages)
})

test('production minifies browser layout, shared runtimes and lazy scripts but preserves public files', async t => {
  const publicScript = 'const readablePublicName = "public"'
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../Home.js'
      export default () => ({ method: 'GET', middlewares: [request => renderPage(request, <Home />)] })`,
    'src/Home.tsx': 'export default function Home() { return <h1>Home</h1> }',
    'site/layout.tsx': `/*! @license site-layout */
      export default function Layout({ children: verboseLayoutChildren }) {
        return <main onClick={() => import('./lazy.js')}>{verboseLayoutChildren}</main>
      }`,
    'site/lazy.js': 'export function format(verboseLazyInput) { return verboseLazyInput.trim() }',
    'public/raw.js': publicScript,
  })
  const previous = process.env.NODE_ENV
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV')
    else Reflect.set(process.env, 'NODE_ENV', previous)
  })
  for (const mode of ['development', 'production']) {
    Reflect.set(process.env, 'NODE_ENV', mode)
    const outputDir = join(options.root, mode)
    const manifest = await buildWeb({ ...options, outputDir, buildId: mode })
    const scripts = await Promise.all(manifest.clientAssets.map(path => readFile(join(outputDir, path), 'utf8')))
    assert.ok(manifest.clientAssets.every(path => path.endsWith('.js')))
    assert.equal(await readFile(join(outputDir, 'public/raw.js'), 'utf8'), publicScript)
    const code = scripts.join('\n')
    assert.ok(code.includes('@license site-layout'))
    for (const name of ['verboseLayoutChildren', 'verboseLazyInput']) {
      assert.equal(code.includes(name), mode === 'development', name)
    }
    if (mode === 'production') {
      scripts.forEach((script, i) => assert.ok(!/^import .* from /m.test(script), manifest.clientAssets[i]))
    }
  }
})

test('the browser layout bundles dependencies outside the shared map using browser conditions', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../Home.js'
      export default () => ({ method: 'GET', middlewares: [request => renderPage(request, <Home />)] })`,
    'src/Home.tsx': 'export default function Home() { return <h1>Home</h1> }',
    'site/layout.tsx': `import { renderToReadableStream } from 'react-dom/server'
      export default function Layout({ children }) {
        return <main><button onClick={() => void renderToReadableStream(<p>Preview</p>)} />{children}</main>
      }`,
  })
  const manifest = await buildWeb(options)
  assert.equal(Object.hasOwn(manifest.importMap.imports, 'react-dom/server'), false)
  const code = await Promise.all(manifest.clientAssets.map(path => readFile(join(options.outputDir, path), 'utf8')))
  assert.match(code.join('\n'), /react-dom-server\.browser\.(?:development|production)\.js/)
})

for (const target of ['layout', 'Controller']) {
  test(`starts a published site with a local CommonJS ${target} dependency`, async t => {
    const layout = target === 'layout'
    const options = await project(t, {
      'package.json': '{"type":"module"}',
      'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
        import Home from '../Home.js'
        ${layout ? 'const title = "catalog"' : 'import title from "../title.cjs"'}
        if (title !== 'catalog') throw new Error('Controller helper resolved the wrong package entry')
        export default () => ({ method: 'GET', middlewares: [request => renderPage(request, <Home title={title} />)] })`,
      'src/Home.tsx': 'export default function Home({ title }) { return <h1>{title}</h1> }',
      'src/title.cjs': `const { basename } = require('node:path')
        module.exports = basename('/products/' + require('catalog-label'))`,
      'node_modules/catalog-label/package.json': JSON.stringify({
        name: 'catalog-label', exports: { require: './label.cjs', import: './label.mjs' },
      }),
      'node_modules/catalog-label/label.cjs': 'module.exports = "catalog"',
      'node_modules/catalog-label/label.mjs': 'export default "wrong entry"',
      'site/layout.tsx': layout
        ? `import wrap from './wrap.cjs'; export default function Layout({ children }) { return wrap(children) }`
        : 'export default function Layout({ children }) { return <main>{children}</main> }',
      'site/wrap.cjs': `const { createElement } = require('react')
        module.exports = children => createElement('main', null, children)`,
    })
    const manifest = await buildWeb(options)
    assert.equal(manifest.pages.length, 1)
    const app = await defineApp({
      plugins: [use(http), use(rscClient({ directory: options.outputDir }))],
    }).start()
    await app.stop()
  })
}

test('checks a shared page file once per Controller compilation', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import { Home, Alternate } from '../pages/Shared.js'
      export default () => ({ method: 'GET', middlewares: [request => request.query.alternate
        ? renderPage(request, <Alternate />) : renderPage(request, <Home />)] })`,
    'src/controllers/other.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import { Home as Page } from '../pages/Shared'
      export default () => ({ method: 'GET', middlewares: [request => renderPage(request, <Page />)] })`,
    'src/pages/Shared.tsx': 'export function Home() { return null }\nexport function Alternate() { return null }',
    'site/layout.tsx': 'export default function Layout({ children }) { return <main>{children}</main> }',
  })
  const shared = await realpath(join(options.root, 'src/pages/Shared.tsx'))
  let reads = 0
  const originalRead = files.readFile
  /** @param {Parameters<typeof files.readFile>} args */
  function observeRead(...args) {
    if (args[0] === shared) reads++
    return Reflect.apply(originalRead, files, args)
  }
  const read = t.mock.method(files, 'readFile', observeRead)
  syncBuiltinESMExports()
  t.after(() => {
    read.mock.restore()
    syncBuiltinESMExports()
  })

  const first = await buildWeb(options)
  // Controller preflight and the independent RSC compilation each inspect the source once.
  assert.equal(reads, 2)
  assert.equal(first.pages.length, 3)
  assert.equal(new Set(first.pages.map(page => page.entryId)).size, 2)

  await buildWeb({ ...options, buildId: 'two', outputDir: join(options.root, 'next-publication') })
  assert.equal(reads, 4)
})

test('rejecting a shared client component reports both Controller locations', async t => {
  const source = `import { renderPage } from '@ainess/rsc-client'
    import Page from '../pages/Shared.js'
    export default request => renderPage(request, <Page />)`
  const options = await project(t, {
    'src/controllers/index.controller.tsx': source,
    'src/controllers/other.controller.tsx': '\n' + source,
    'src/pages/Shared.tsx': "'use client'; export default function Page() { return null }",
    'site/layout.tsx': 'export default function Layout({ children }) { return <main>{children}</main> }',
  })
  await assert.rejects(buildWeb(options), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /index\.controller\.tsx:3:\d+.*must be a server component/)
    assert.match(error.message, /other\.controller\.tsx:4:\d+.*must be a server component/)
    return true
  })
})

test('unresolvable page JSX identifies its source position and leaves the output unpublished', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import {renderPage} from '@ainess/rsc-client'
      const Home = () => null
      export default () => renderPage({}, <Home />)`,
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  await assert.rejects(buildWeb(options), /index\.controller\.tsx:3:\d+.*static import/)
  assert.deepEqual((await readdir(options.root)).sort(), ['node_modules', 'site', 'src'])
})

test('cancelling an esbuild Controller read rejects with the original reason and removes staging', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../Home.js'
      export default () => ({ method: 'GET', middlewares: [request => renderPage(request, <Home />)] })`,
    'src/Home.tsx': 'export default function Home() { return <h1>Home</h1> }',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  const controller = await realpath(join(options.root, 'src/controllers/index.controller.tsx'))
  const cancellation = new AbortController()
  const reason = new Error('cancelled while esbuild read the Controller')
  const original = files.readFile
  const mock = t.mock.method(files, 'readFile', (/** @type {Parameters<typeof files.readFile>} */ ...args) => {
    if (args[0] === controller) cancellation.abort(reason)
    return Reflect.apply(original, files, args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  await assert.rejects(buildWeb({ ...options, signal: cancellation.signal }), error => error === reason)
  assert.deepEqual((await readdir(options.root)).sort(), ['node_modules', 'site', 'src'])
})

test('copy failures survive cancellation of a parallel website compilation', { timeout: 5_000 }, async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../Home.js'
      export default request => renderPage(request, <Home />)`,
    'src/Home.tsx': 'export default function Home() { return null }',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
    'public/logo.txt': 'public asset',
  })
  const page = await realpath(join(options.root, 'src/Home.tsx'))
  const asset = await realpath(join(options.root, 'public/logo.txt'))
  const cancellation = new AbortController()
  let noteRead = () => {}
  const reading = new Promise(resolve => { noteRead = () => resolve(undefined) })
  let allowRead = () => {}
  const release = new Promise(resolve => { allowRead = () => resolve(undefined) })
  let reads = 0
  const { readFile: originalRead, copyFile: originalCopy } = files
  const read = t.mock.method(files, 'readFile', async (/** @type {Parameters<typeof files.readFile>} */ ...args) => {
    if (args[0] === page && ++reads === 2) {
      noteRead()
      await release
    }
    return Reflect.apply(originalRead, files, args)
  })
  const copy = t.mock.method(files, 'copyFile', async (/** @type {Parameters<typeof files.copyFile>} */ ...args) => {
    if (args[0] === asset) {
      await reading
      await rm(asset)
      cancellation.abort(new Error('website build cancelled'))
      allowRead()
    }
    return Reflect.apply(originalCopy, files, args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    read.mock.restore()
    copy.mock.restore()
    syncBuiltinESMExports()
  })
  await assert.rejects(buildWeb({ ...options, signal: cancellation.signal }), { code: 'ENOENT', path: asset })
  assert.deepEqual((await readdir(options.root)).sort(), ['node_modules', 'public', 'site', 'src'])
})

test('a failed website manifest write stops further finalization work', { timeout: 5_000 }, async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../Home.js'
      export default request => renderPage(request, <Home />)`,
    'src/Home.tsx': 'export default function Home() { return null }',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  const staging = join(await realpath(options.root), '.ainess-web-')
  const cancellation = new AbortController()
  const original = files.writeFile
  let reportFailure = () => {}
  const manifestFailed = new Promise(resolve => { reportFailure = () => resolve(undefined) })
  let writingPackage = false
  const write = t.mock.method(files, 'writeFile', async (/** @type {Parameters<typeof files.writeFile>} */ ...args) => {
    const path = args[0]
    if (typeof path === 'string' && path.startsWith(staging)) {
      if (basename(path) === 'web-manifest.json') {
        await mkdir(path)
        try {
          return await Reflect.apply(original, files, args)
        } catch (error) {
          reportFailure()
          await nextTurn()
          throw error
        }
      }
      if (basename(path) === 'package.json') {
        writingPackage = true
        await manifestFailed
        cancellation.abort(new Error('cancel the package write'))
      }
    }
    return Reflect.apply(original, files, args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    reportFailure()
    write.mock.restore()
    syncBuiltinESMExports()
  })
  await assert.rejects(buildWeb({ ...options, signal: cancellation.signal }), { code: 'EISDIR' })
  assert.equal(writingPackage, false)
  assert.deepEqual((await readdir(options.root)).sort(), ['node_modules', 'site', 'src'])
})

test('rejects publication inside the directories the builder scans and copies', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': '',
    'public/logo.txt': 'read only',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  for (const source of ['public', 'src/controllers']) {
    await assert.rejects(buildWeb({ ...options, outputDir: join(options.root, source, 'out') }),
      /Website output must be outside the Controller and public source directories/)
  }
})

test('Controller release paths use the Loader retry during a Darwin symlink switch', {
  skip: process.platform !== 'darwin',
}, async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../Home.js'
      export default request => renderPage(request, <Home />)`,
    'src/Home.tsx': 'export default function Home() { return null }',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  const controllers = join(await realpath(options.root), 'current-controllers')
  await symlink(join(options.root, 'src/controllers'), controllers, 'junction')
  const original = files.realpath
  let lookups = 0
  const lookup = t.mock.method(files, 'realpath', (/** @type {Parameters<typeof files.realpath>} */ ...args) => {
    if (args[0] === controllers && ++lookups <= 2) {
      return Promise.reject(Object.assign(new Error('release link changed'), { code: 'EINVAL', syscall: 'realpath' }))
    }
    return Reflect.apply(original, files, args)
  })
  syncBuiltinESMExports()
  t.after(() => { lookup.mock.restore(); syncBuiltinESMExports() })

  const manifest = await buildWeb({ ...options, controllers })
  assert.equal(manifest.pages[0].path, '/')
  assert.equal(lookups, 3)
})

test('compiles a statically imported namespace and a parenthesized JSX argument', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import * as web from '@ainess/rsc-client'
      import * as Catalog from '../pages/Catalog.js'
      export default () => ({method: 'GET', middlewares: [request => web.renderPage(request, (<Catalog.Main />))]})`,
    'src/pages/Catalog.tsx': 'export function Main() { return <h1>Catalog</h1> }',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  const manifest = await buildWeb(options)
  const emitted = await readFile(join(options.outputDir, 'controllers/index.controller.js'), 'utf8')
  assert.match(emitted, /renderPage\(request, \{.*"entryId": "page-/)
  assert.doesNotMatch(emitted, /Catalog/)
  assert.equal(manifest.pages[0].path, '/')
})

test('resolves Controller helper and page imports in the scope of each call', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Page from '../pages/Home.js'
      function callLocal(renderPage) { return renderPage() }
      function format(Page) { return Page }
      export default () => ({ method: 'GET', middlewares: [request => {
        if (request.local) return callLocal(() => 'local result')
        if (request.shadowPage) {
          const Page = () => null
          return Page()
        }
        return (renderPage)(request, <Page title={format(callLocal(() => 'visible'))} />)
      }] })`,
    'src/pages/Home.tsx': 'export default function Home() { return null }',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  const manifest = await buildWeb(options)
  assert.equal(manifest.pages.length, 1)
  const emitted = await readFile(join(options.outputDir, 'controllers/index.controller.js'), 'utf8')
  assert.match(emitted, /function callLocal\((\w+)\) \{\s*return \1\(\)/)
  assert.match(emitted, /renderPage\(request, \{.*"entryId": "page-/)
})

test('keeps page imports only when the emitted Controller uses their bindings', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.jsx': `import { renderPage } from '@ainess/rsc-client'
      import Page from '../pages/Home.js'
      import Details from '../pages/Details.js'
      import * as target from '../pages/Target.js'
      export * as Page from '../services/metadata.js'
      function label(Page) { return { Page }.Page }
      function constructor() { return new.target }
      export default () => ({ method: 'GET', middlewares: [request => {
        if (request.detail) return renderPage(request, <Details title={Details.title} />)
        if (request.target) return renderPage(request, <target.Page value={constructor()} />)
        return renderPage(request, <Page title={label(request.Page)} />)
      }] })`,
    'src/pages/Home.tsx': `if (process.env.NODE_ENV) throw new Error('unused page loaded in Controller')
      export default function Home() { return null }`,
    'src/pages/Details.tsx': `if (process.env.NODE_ENV) throw new Error('used page loaded in Controller')
      export default function Details() { return null }
      Details.title = 'Details'`,
    'src/pages/Target.tsx': `if (process.env.NODE_ENV) throw new Error('unused namespace loaded in Controller')
      export function Page() { return null }`,
    'src/services/metadata.js': 'export const label = "catalog"',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  await buildWeb(options)
  const emitted = await readFile(join(options.outputDir, 'controllers/index.controller.js'), 'utf8')
  assert.doesNotMatch(emitted, /unused page loaded in Controller/)
  assert.doesNotMatch(emitted, /unused namespace loaded in Controller/)
  assert.match(emitted, /used page loaded in Controller/)
})

test('keeps TypeScript page types out of Controller runtime imports', async t => {
  const options = await project(t, {
    'tsconfig.json': '{"compilerOptions":{"verbatimModuleSyntax":true}}',
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../pages/Home.js'
      import * as Catalog from '../pages/Catalog.js'
      export type { Home }
      export default () => ({ method: 'GET', middlewares: [request => {
        const title: Catalog.PageTitle = 'typed page'
        const props = { title } satisfies Parameters<typeof Home>[0]
        const details: Parameters<typeof Catalog.Details>[0] = props
        if (request.query.details) return renderPage(request, <Catalog.Details {...details} />)
        return renderPage(request, <Home {...props} />)
      }] })`,
    'src/controllers/live.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Live from '../pages/Live.js'
      export default () => ({ method: 'GET', middlewares: [request => {
        const title = (Live as typeof Live).title
        return renderPage(request, <Live title={title} />)
      }] })`,
    'src/pages/Home.tsx': `import React from 'react'
      if ('useState' in React) throw new Error('Home must load only in the React server graph')
      export default function Home({ title }: { title: string }) { return <h1>{title}</h1> }`,
    'src/pages/Catalog.tsx': `import React from 'react'
      if ('useState' in React) throw new Error('Catalog must load only in the React server graph')
      export type PageTitle = string
      export function Details({ title }: { title: PageTitle }) { return <h1>{title}</h1> }`,
    'src/pages/Live.tsx': `export default function Live({ title }: { title: string }) { return <h1>{title}</h1> }
      Live.title = 'runtime page import'`,
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  await buildWeb(options)
  const compiled = join(options.outputDir, 'controllers')
  assert.doesNotMatch(await readFile(join(compiled, 'index.controller.js'), 'utf8'), /must load only in the React server graph/)
  assert.match(await readFile(join(compiled, 'live.controller.js'), 'utf8'), /runtime page import/)

  const app = await defineApp({
    plugins: [use(http), use(rscClient({ directory: options.outputDir }))],
    entries: [use(httpListener, { host: '127.0.0.1', port: 0 })],
  }).start()
  t.after(() => app.stop())
  const address = app.ctx.http.address()
  assert.ok(address)
  const origin = 'http://127.0.0.1:' + address.port
  const pages = /** @type {const} */ ([
    ['/', 'typed page'], ['/?details=1', 'typed page'], ['/live', 'runtime page import'],
  ])
  for (const [path, heading] of pages) {
    /** @type {Response} */
    const response = await fetch(origin + path)
    assert.equal(response.status, 200)
    assert.ok((await response.text()).includes(`<h1>${heading}</h1>`))
  }
})

test('rejects a page shadowed by a hoisted declaration in its own function', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Page from '../pages/Home.js'
      export default request => {
        if (request.condition) { var Page = () => null }
        return renderPage(request, <Page />)
      }`,
    'src/pages/Home.tsx': 'export default function Home() { return null }',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  await assert.rejects(buildWeb(options), /index\.controller\.tsx:5:\d+.*static import/)
})

test('compiles a statically imported page with a Unicode identifier', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import 页面 from '../pages/Home.js'
      export default request => renderPage(request, <页面 title="商品" />)`,
    'src/pages/Home.tsx': 'export default function Home() { return null }',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  const manifest = await buildWeb(options)
  assert.equal(manifest.pages.length, 1)
  const emitted = await readFile(join(options.outputDir, 'controllers/index.controller.js'), 'utf8')
  assert.match(emitted, /renderPage\(request, \{.*"entryId": "page-/)
})

test('validates the actual page component when a module re-exports it', async t => {
  for (const [name, { source, valid }] of Object.entries({
    ordinary: {
      source: 'export default function Actual({ title }) { return <h1>{title}</h1> }',
      valid: true,
    },
    memo: {
      source: `import { memo } from 'react'
        export default memo(function Actual({ title }) { return <h1>{title}</h1> })`,
      valid: true,
    },
    forwardRef: {
      source: `import { forwardRef } from 'react'
        export default forwardRef(function Actual({ title }, _ref) { return <h1>{title}</h1> })`,
      valid: true,
    },
    lazy: {
      source: `import { lazy } from 'react'
        export default lazy(async () => ({ default: function Actual({ title }) { return <h1>{title}</h1> } }))`,
      valid: true,
    },
    clientReference: {
      source: "'use client'; export default function Actual() { return null }",
      valid: false,
    },
    serverReference: {
      source: "'use server'; export default async function Actual() { return 'unexpected server action' }",
      valid: false,
    },
    otherValue: {
      source: 'export default 13',
      valid: false,
    },
  })) {
    await t.test(name, { timeout: 5000 }, async t => {
      const options = await project(t, {
        'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
          import Page from '../pages/index.js'
          export default request => renderPage(request, <Page />)`,
        'src/pages/index.ts': "export { default } from './Actual.js'",
        'src/pages/Actual.tsx': source,
        'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
      })
      const manifest = await buildWeb(options)
      const artifact = await openRscArtifact(join(options.outputDir, manifest.rscDirectory), { signal: t.signal })
      const startWorker = () => startRscArtifactWorker(artifact, { signal: t.signal })
      if (!valid) {
        await assert.rejects(startWorker().then(worker => worker.close()), /index\.ts.*server component/)
        return
      }

      const worker = await startWorker()
      t.after(() => worker.close())
      const stream = await worker.render({
        target: { ...manifest.build, entryId: manifest.pages[0].entryId },
        input: { title: 'barrel page output' },
        context: null,
      })
      let flight = ''
      try {
        for await (const bytes of stream.flight) flight += Buffer.from(bytes).toString()
      } finally {
        await stream.close()
      }
      assert.match(flight, /^[0-9a-f]+:\["\$","h1",[^\n]*"barrel page output"/m)
      assert.doesNotMatch(flight, /^[0-9a-f]+:E\{/m)
    })
  }
})

test('rejects nested JSX in children, attributes, and prop spreads', async t => {
  for (const jsx of [
    '<Page><b>Nested</b></Page>',
    '<Page value={request.ok ? <b>Nested</b> : null} />',
    '<Page {...{ value: <>Nested</> }} />',
  ]) {
    await t.test(jsx, async t => {
      const options = await project(t, {
        'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
          import Page from '../pages/Home.js'
          export default request => renderPage(request, ${jsx})`,
        'src/pages/Home.tsx': 'export default function Home() { return null }',
        'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
      })
      await assert.rejects(buildWeb(options), /index\.controller\.tsx:3:\d+.*Nested JSX/)
      assert.ok(!(await readdir(options.root)).includes('published'))
    })
  }
})

test('rejects a public filename that would register an HTTP wildcard', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../pages/Home.js'
      export default () => ({ method: 'GET', middlewares: [request => renderPage(request, <Home />)] })`,
    'src/pages/Home.tsx': 'export default function Home() { return <h1>Home</h1> }',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
    'public/picture*.svg': '<svg xmlns="http://www.w3.org/2000/svg" />',
  })
  await assert.rejects(buildWeb(options), /Invalid web manifest asset list/)
  assert.ok(!(await readdir(options.root)).includes('published'))
})

test('aborting startup stops waiting for the layout module to finish evaluation', async t => {
  const options = await project(t, {
    'src/controllers/index.controller.tsx': `import { renderPage } from '@ainess/rsc-client'
      import Home from '../pages/Home.js'
      export default () => ({ method: 'GET', middlewares: [request => renderPage(request, <Home />)] })`,
    'src/pages/Home.tsx': 'export default function Home() { return <h1>Home</h1> }',
    'site/layout.tsx': 'export default function Layout({children}) { return <main>{children}</main> }',
  })
  await buildWeb(options)
  await writeFile(join(options.outputDir, 'layout.mjs'), `
    process.emit('ainess:web:test:layout-started')
    await new Promise(resolve => setTimeout(resolve, 800))
    export default function Layout() { return null }
  `)
  const cancel = new AbortController()
  const app = defineApp({ plugins: [
    use(http),
    use(rscClient({ directory: options.outputDir, signal: cancel.signal })),
  ] })
  const entered = once(process, 'ainess:web:test:layout-started', { signal: AbortSignal.timeout(3000) })
  const starting = app.start()
  const failed = assert.rejects(starting, error => error instanceof Error && error.cause === cancel.signal.reason)
  await entered
  cancel.abort(new Error('Layout startup cancelled'))
  const deadline = new AbortController()
  try {
    await Promise.race([failed, delay(250, undefined, { signal: deadline.signal }).then(() => {
      assert.fail('Startup still waiting for the layout import')
    })])
  } finally {
    deadline.abort()
  }
})
