import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { http, httpListener } from '@ainess/http'
import { isVerifiedRscArtifact, openRscArtifact } from '@ainess/rsc/artifact'
import { RSC_FLIGHT_RUNTIME, RSC_MANIFEST } from '@ainess/rsc/manifest'
import { mountRscHostRenderer } from '@ainess/rsc-host'
import { Context } from '@deepseek-ai/cordis'
import { prepareRscHostBuilds } from '../dist/builds.js'

const prefix = '/_host/assets'
const encodedStyle = 'browser/style%20%2B%20%23%25.css'
const stylePath = 'browser/style + #%.css'

/**
 * @param {import('node:test').TestContext} t
 * @param {string} buildId
 * @param {{interactive?: boolean; format?: string; styles?: string[]}} [options]
 */
async function artifact(t, buildId, { interactive = true, format = RSC_FLIGHT_RUNTIME.format, styles } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-host-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  /** @type {[string, string, true?][]} */
  const files = [['server.mjs', 'throw new Error("server runtime should only load in its provider")']]
  if (interactive) files.push(
    ['ssr/index.mjs', `export const clientModules = { card: () => ({ label: ${JSON.stringify(buildId)} }) }`],
    ['browser/index.mjs', `export const label = ${JSON.stringify(buildId)}`, true],
    [stylePath, `/* ${buildId} */`, true],
  )
  if (styles) files.push(['browser/theme', 'body { color: purple }', true])
  const listed = await Promise.all(files.map(async ([path, source, isPublic]) => {
    const file = join(directory, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, source)
    return {
      path,
      size: Buffer.byteLength(source),
      sha256: createHash('sha256').update(source).digest('hex'),
      ...(isPublic && { public: isPublic }),
    }
  }))
  await writeFile(join(directory, RSC_MANIFEST), JSON.stringify({
    version: 1, moduleId: 'catalog', buildId, runtime: { ...RSC_FLIGHT_RUNTIME, format },
    entries: ['list'], ...(interactive && { functions: ['save'] }),
    targets: { server: 'server.mjs', ...(interactive && { ssr: 'ssr/index.mjs', browser: 'browser/index.mjs' }) },
    files: listed, styles,
  }))

  /** @type {import('@ainess/rsc').RscRenderRequest[]} */
  const renders = []
  /** @type {import('@ainess/rsc').RscFunctionRequest[]} */
  const invokes = []
  /** @type {import('@ainess/rsc').RscRenderer} */
  const renderer = {
    async render(request) {
      renders.push(request)
      return result(buildId)
    },
  }
  /** @type {import('@ainess/rsc').RscFunctionInvoker} */
  const functions = {
    async invoke(request) {
      invokes.push(request)
      return result(buildId)
    },
  }
  return { directory, renderer, functions, renders, invokes }
}

/** @param {string} label */
function result(label) {
  return {
    flight: (async function* () { yield Buffer.from(label) })(),
    async close() {},
  }
}

test('selects the exact registered render, function and SSR module for each version', async t => {
  const first = await artifact(t, 'first', { styles: [stylePath] })
  const second = await artifact(t, 'second')
  const builds = await prepareRscHostBuilds([first, second], prefix)
  const target = { moduleId: 'catalog', buildId: 'first', entryId: 'list' }
  const action = { moduleId: 'catalog', buildId: 'second', functionId: 'save' }
  const renderRequest = { target, input: { category: 'books' }, context: { user: 'reader' } }
  const functionRequest = { target: action, body: result('[]').flight, contentType: 'text/plain', context: null }

  assert.equal(await text((await builds.render(renderRequest)).flight), 'first')
  assert.equal(await text((await builds.invoke(functionRequest)).flight), 'second')
  assert.deepEqual(first.renders, [renderRequest])
  assert.deepEqual(second.invokes, [functionRequest])
  assert.deepEqual(await builds.loadClientModule('catalog/first/card'), { label: 'first' })
  assert.deepEqual(await builds.loadClientModule('catalog/second/card'), { label: 'second' })
  assert.deepEqual(builds.lookup(target)?.browser, {
    moduleId: 'catalog', buildId: 'first', url: `${prefix}/catalog/first/browser/index.mjs`,
  })
  assert.deepEqual(builds.lookup(target)?.styles, [`${prefix}/catalog/first/${encodedStyle}`])

  await assert.rejects(builds.render({ ...renderRequest, target: { ...target, buildId: 'stale' } }),
    { code: 'BUILD_MISMATCH' })
  await assert.rejects(builds.render({ ...renderRequest, target: { ...target, entryId: 'missing' } }),
    { code: 'ENTRY_NOT_FOUND' })
  await assert.rejects(builds.invoke({ ...functionRequest, target: { ...action, functionId: 'constructor' } }),
    { code: 'FUNCTION_NOT_FOUND' })
  await assert.rejects(builds.invoke({ ...functionRequest, target: { ...action, buildId: 'stale' } }),
    { code: 'BUILD_MISMATCH' })
  assert.equal(first.renders.length, 1)
  assert.equal(second.invokes.length, 1)
})

test('requires a verified compatible artifact and rejects duplicate registered identities', async t => {
  const first = await artifact(t, 'first')
  const duplicate = await artifact(t, 'first')
  const incompatible = await artifact(t, 'incompatible', { format: 'unspecified' })
  await assert.rejects(prepareRscHostBuilds([first, duplicate], prefix), /duplicate.*catalog\/first/i)
  await assert.rejects(prepareRscHostBuilds([incompatible], prefix), /incompatible RSC runtime format/i)
  for (const path of ['/', '//outside.example', '/assets/', '/assets/:id', '/nested/../assets', '/assets?x=y']) {
    await assert.rejects(prepareRscHostBuilds([first], path), /asset.*path/i)
  }
  const reason = new Error('cancelled preparation')
  await assert.rejects(prepareRscHostBuilds([first], prefix, AbortSignal.abort(reason)), error => error === reason)
  await rm(join(first.directory, 'server.mjs'))
  await assert.rejects(prepareRscHostBuilds([first], prefix), /missing.*server\.mjs/)
})

test('a local preverified artifact is reused and bound to its deployment directory', async t => {
  const first = await artifact(t, 'first')
  const second = await artifact(t, 'second')
  const verified = await openRscArtifact(first.directory)
  const registered = { ...first, directory: verified.root, artifact: verified }
  const builds = await prepareRscHostBuilds([registered], prefix)
  assert.equal(builds.lookup({ moduleId: 'catalog', buildId: 'first' })?.manifest, verified.manifest)
  const copy = { ...registered, artifact: { ...verified } }
  const rechecked = await prepareRscHostBuilds([copy], prefix)
  const manifest = rechecked.lookup({ moduleId: 'catalog', buildId: 'first' })?.manifest
  assert.deepEqual(manifest, verified.manifest)
  assert.notEqual(manifest, verified.manifest)
  await assert.rejects(prepareRscHostBuilds([{ ...copy, directory: join(second.directory, 'missing') }], prefix),
    { code: 'ENOENT' })
  await assert.rejects(prepareRscHostBuilds([{ ...registered, directory: second.directory }], prefix), /directory.*match/)
})

test('the Host verifies its directory when a handle comes from another installation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ainess-rsc-installation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const packageDirectory = join(root, 'node_modules', '@ainess', 'rsc')
  await mkdir(packageDirectory, { recursive: true })
  const original = new URL('../', import.meta.resolve('@ainess/rsc/artifact'))
  await cp(new URL('package.json', original), join(packageDirectory, 'package.json'))
  await cp(new URL('dist/', original), join(packageDirectory, 'dist'), { recursive: true })
  const alternate = /** @type {typeof import('@ainess/rsc/artifact')} */ (
    await import(pathToFileURL(join(packageDirectory, 'dist', 'artifact.js')).href)
  )
  assert.notEqual(alternate.openRscArtifact, openRscArtifact)
  const first = await artifact(t, 'first')
  const second = await artifact(t, 'second')
  const foreign = await alternate.openRscArtifact(first.directory)
  assert.equal(alternate.isVerifiedRscArtifact(foreign), true)
  assert.equal(isVerifiedRscArtifact(foreign), false)

  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const host = await mountRscHostRenderer(app.http, {
    assetsPath: prefix,
    builds: [{ ...first, artifact: foreign }, { ...second, artifact: foreign }],
  })
  t.after(() => host.close())
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`
  for (const buildId of ['first', 'second']) {
    const response = await fetch(`${origin}${prefix}/catalog/${buildId}/${encodedStyle}`)
    assert.equal(response.status, 200)
    assert.equal(await response.text(), `/* ${buildId} */`)
  }
})

test('supports render-only builds and keeps declared functions unavailable without a registered provider', async t => {
  const plain = await artifact(t, 'plain', { interactive: false })
  const interactive = await artifact(t, 'interactive')
  const renderOnly = { directory: interactive.directory, renderer: interactive.renderer }
  const builds = await prepareRscHostBuilds([plain, renderOnly], prefix)
  assert.equal(builds.lookup({ moduleId: 'catalog', buildId: 'plain' })?.browser, undefined)
  assert.deepEqual(builds.lookup({ moduleId: 'catalog', buildId: 'plain' })?.styles, [])
  await assert.rejects(builds.invoke({
    target: { moduleId: 'catalog', buildId: 'interactive', functionId: 'save' },
    body: result('[]').flight, contentType: 'text/plain', context: null,
  }), { code: 'FUNCTION_NOT_FOUND' })
  assert.equal(interactive.invokes.length, 0)
})

test('serves only public files from the exact immutable build through HTTP', async t => {
  const first = await artifact(t, 'first')
  const second = await artifact(t, 'second', { styles: ['browser/theme'] })
  const longId = 'revision-'.padEnd(128, 'a')
  const long = await artifact(t, longId, { styles: [] })
  const builds = await prepareRscHostBuilds([first, second, long], prefix)
  assert.deepEqual(builds.lookup({ moduleId: 'catalog', buildId: 'first' })?.styles, [])
  assert.deepEqual(builds.lookup({ moduleId: 'catalog', buildId: 'second' })?.styles,
    [`${prefix}/catalog/second/browser/theme`])
  assert.deepEqual(builds.lookup({ moduleId: 'catalog', buildId: longId })?.styles, [])
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(http).await()
  const route = `${prefix}/*`
  app.http.route('GET', route, builds.assets)
  app.http.route('HEAD', route, builds.assets)
  await app.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
  const address = app.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`
  const stylesheet = `${origin}${prefix}/catalog/first/${encodedStyle}`

  const response = await fetch(stylesheet)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=31536000, immutable')
  assert.match(response.headers.get('Content-Type') ?? '', /^text\/css/)
  assert.equal(await response.text(), '/* first */')
  const head = await fetch(stylesheet, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('Content-Length'), String(Buffer.byteLength('/* first */')))
  assert.equal(await head.text(), '')
  const theme = await fetch(`${origin}${prefix}/catalog/second/browser/theme`)
  assert.match(theme.headers.get('Content-Type') ?? '', /^text\/css/)
  assert.equal(await theme.text(), 'body { color: purple }')
  assert.equal(await (await fetch(stylesheet.replace('/first/', '/second/'))).text(), '/* second */')
  assert.equal(await (await fetch(stylesheet.replace('/first/', `/${longId}/`))).text(), `/* ${longId} */`)
  for (const path of ['catalog/first/server.mjs', 'catalog/first/ssr/index.mjs', 'catalog/stale/browser/index.mjs',
    'catalog/first/browser/%2E%2E%2Fserver.mjs', 'catalog%2Ffirst/first/browser/index.mjs']) {
    const missing = await fetch(`${origin}${prefix}/${path}`)
    assert.equal(missing.status, 404, path)
    await missing.body?.cancel()
  }
})
