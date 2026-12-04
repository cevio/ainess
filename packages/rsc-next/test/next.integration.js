import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, cp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { http, httpListener } from '@ainess/http'
import { httpNext } from '@ainess/http-next'
import { getHttpRequestSignal } from '@ainess/http/request-signal'
import { RscFunctionError } from '@ainess/rsc'
import { createRscAssetHandler, createRscFunctionHandler } from '@ainess/rsc/http'
import { openRscArtifact } from '@ainess/rsc/artifact'
import { getRscBuildAssets } from '@ainess/rsc/modules'
import { startRscArtifactWorker } from '@ainess/rsc/worker'
import { buildRscModule } from '@ainess/rsc-build'
import { withRscNextContentFirst } from '@ainess/rsc-next'
import { prepareRscNextFragment } from '@ainess/rsc-next/fragment'
import { Context } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { verifyNextStreaming, verifyRscNextBrowser } from './next-browser.js'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)
const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const workspaceRoot = fileURLToPath(new URL('../../../', import.meta.url))
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url))
const host = '127.0.0.1'

/** @param {string} directory */
async function prepareProject(directory) {
  await cp(join(fixtures, 'web'), directory, { recursive: true, filter: path => !path.endsWith('.d.ts') })
  await writeFile(join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  const modules = join(directory, 'node_modules')
  const dependencies = join(packageRoot, 'node_modules')
  const bridge = join(modules, 'ainess-rsc-next-fixture')
  await mkdir(bridge, { recursive: true })
  await mkdir(join(modules, '@ainess'))
  for (const name of (await readdir(dependencies)).filter(name => name !== '@ainess' && name !== '.bin')) {
    await symlink(join(dependencies, name), join(modules, name), 'junction')
  }
  for (const name of await readdir(join(dependencies, '@ainess'))) {
    await symlink(join(dependencies, '@ainess', name), join(modules, '@ainess', name), 'junction')
  }
  await symlink(packageRoot, join(modules, '@ainess/rsc-next'), 'junction')
  await writeFile(join(bridge, 'package.json'), JSON.stringify({ name: 'ainess-rsc-next-fixture', type: 'module',
    exports: './index.js' }))
  const entry = join(bridge, 'index.js')
  await writeFile(entry, `let resolveFragments
    export function configure(callback) { resolveFragments = callback }
    export function prepareFragments() { return resolveFragments() }
  `)
  return pathToFileURL(entry).href
}

async function compileBrowser() {
  const options = /** @type {const} */ ({
    absWorkingDir: packageRoot, bundle: true, platform: 'browser', format: 'esm', write: false,
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  })
  const [shared, bridge] = await Promise.all([
    build({ ...options, stdin: { resolveDir: packageRoot, contents: `
      export { default as React } from 'react'
      export { default as ReactDOM } from 'react-dom'
      export { default as JSX } from 'react/jsx-runtime'
      export { hydrateRoot } from 'react-dom/client'
    ` } }),
    build({ ...options, stdin: { resolveDir: packageRoot, contents: `
      const imports = document.createElement('script')
      imports.type = 'importmap'
      imports.textContent = JSON.stringify({ scopes: { '/assets/': {
        react: new URL('./react.mjs', import.meta.url).href,
        'react/jsx-runtime': new URL('./jsx.mjs', import.meta.url).href,
        'react-dom': new URL('./react-dom.mjs', import.meta.url).href,
      } } })
      document.body.append(imports)
      export { hydrateRscNextIsland } from './dist/browser.js'
    ` }, alias: { react: '/runtime/react.mjs', 'react-dom': '/runtime/react-dom.mjs',
      'react-dom/client': '/runtime/client.mjs' }, external: ['/runtime/*'] }),
  ])
  return new Map([
    ['/runtime/vendor.mjs', shared.outputFiles[0].text],
    ['/runtime/island.mjs', bridge.outputFiles[0].text],
    ['/runtime/react.mjs', `import { React } from './vendor.mjs'; export default React
      export const { createElement, useActionState, useEffect, useRef } = React`],
    ['/runtime/jsx.mjs', `import { JSX } from './vendor.mjs'; export const { jsx, jsxs, Fragment } = JSX`],
    ['/runtime/react-dom.mjs', `export { ReactDOM as default } from './vendor.mjs'`],
    ['/runtime/client.mjs', `export { hydrateRoot } from './vendor.mjs'`],
  ])
}

/** @param {string} directory @param {string} buildId @param {string} title */
async function publish(directory, buildId, title) {
  const root = join(directory, `source-${buildId}`)
  await cp(join(fixtures, 'module'), root, { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ private: true }))
  await writeFile(join(root, 'release.js'), `export const title = ${JSON.stringify(title)}\n`)
  const outputDir = join(directory, `artifact-${buildId}`)
  await buildRscModule({
    root, outputDir, moduleId: 'editor', buildId, entries: { page: { source: 'page.jsx' } },
  })
  const artifact = await openRscArtifact(outputDir)
  const { manifest } = artifact
  const prefix = `/assets/${manifest.moduleId}/${manifest.buildId}`
  const { ssrBuild, browserBuild } = getRscBuildAssets(artifact, prefix)
  assert.ok(ssrBuild && browserBuild)
  return { artifact, outputDir, manifest, ssrBuild, prefix, browserBuild }
}

test('production Next serves versioned Ainess islands with native scripts after body content', { timeout: 120_000 }, async t => {
  if (process.env.NODE_ENV !== 'production') {
    const { NODE_TEST_CONTEXT: _testContext, ...env } = process.env
    const { stdout } = await exec(process.execPath, ['--test', fileURLToPath(import.meta.url)], {
      env: { ...env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' }, timeout: 110_000,
    })
    assert.match(stdout, /production Next serves versioned Ainess islands/)
    t.diagnostic(stdout.trim())
    return
  }
  const turbopack = process.env.AINESS_TEST_NEXT_TURBOPACK === '1'
  const location = turbopack ? workspaceRoot : tmpdir()
  const directory = await mkdtemp(join(location, '.ainess-rsc-next-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  if (turbopack) process.env.AINESS_RSC_NEXT_FIXTURE_ROOT = workspaceRoot
  const web = join(directory, 'next')
  const bridgeEntry = await prepareProject(web)
  await symlink(join(web, 'node_modules'), join(directory, 'node_modules'), 'junction')
  const [published, compiled, nextBuild] = await Promise.allSettled([
    Promise.all([publish(directory, 'one', 'Alpha'), publish(directory, 'two', 'Beta')]),
    compileBrowser(),
    exec(process.execPath, [require.resolve('next/dist/bin/next'), 'build', turbopack ? '--turbopack' : '--webpack'], {
      cwd: web, env: { ...process.env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' }, maxBuffer: 1_048_576,
    }),
  ])
  if (published.status === 'rejected') throw published.reason
  if (compiled.status === 'rejected') throw compiled.reason
  if (nextBuild.status === 'rejected') throw nextBuild.reason
  const artifacts = published.value
  const assets = compiled.value
  assert.deepEqual(artifacts[0].manifest.functions, artifacts[1].manifest.functions)
  assert.equal(artifacts[0].manifest.functions?.length, 1)
  /** @type {(Awaited<ReturnType<typeof publish>> & { worker: Awaited<ReturnType<typeof startRscArtifactWorker>> })[]} */
  const deployments = []
  const app = new Context()
  try {
    for (const artifact of artifacts) {
      const worker = await startRscArtifactWorker(artifact.artifact, { signal: AbortSignal.timeout(8_000) })
      deployments.push({ ...artifact, worker })
    }

    /** @type {{ configure(callback: typeof import('ainess-rsc-next-fixture').prepareFragments): void }} */
    const bridge = await import(bridgeEntry)
    let releaseSlowBuild = () => {}
    const slowBuild = new Promise(resolve => { releaseSlowBuild = () => resolve(undefined) })
    /** @param {(typeof deployments)[number]} deployment */
    async function prepareFragment({ manifest, worker, ssrBuild, browserBuild }) {
      if (manifest.buildId === 'two') await slowBuild
      return prepareRscNextFragment(worker, {
        target: { moduleId: manifest.moduleId, buildId: manifest.buildId, entryId: 'page' },
        input: null, context: null, signal: getHttpRequestSignal(),
      }, { id: manifest.buildId, ssrBuild, browserBuild, actionPath: '/rsc-actions' })
    }
    bridge.configure(() => deployments.map(deployment => ({
      id: deployment.manifest.buildId, ready: prepareFragment(deployment),
    })))

    await app.plugin(http).await()
    for (const deployment of deployments) {
      const { prefix, outputDir, manifest } = deployment
      app.http.route('GET', `${prefix}/*`, createRscAssetHandler(outputDir, manifest))
    }
    for (const [path, contents] of assets) {
      app.http.route('GET', path, request => { request.type = 'text/javascript'; request.body = contents })
    }
    let origin = ''
    app.http.route('POST', '/rsc-actions', createRscFunctionHandler({
      async invoke(request) {
        const deployment = deployments.find(({ manifest }) => manifest.moduleId === request.target.moduleId &&
          manifest.buildId === request.target.buildId)
        if (!deployment?.worker.functions) throw new RscFunctionError('FUNCTION_NOT_FOUND', 'Unknown test build')
        return deployment.worker.functions.invoke(request)
      },
    }, {
      authorize(request) {
        if (request.get('origin') !== origin) request.throw(403)
        return { user: 'reader' }
      },
    }))
    await app.plugin(httpListener, { host, port: 0,
      prepare: withRscNextContentFirst(httpNext({ dir: web, dev: false, routing: 'koa-first' })),
    }).await()
    const address = app.http.address()
    assert.ok(address)
    origin = `http://${host}:${address.port}`
    const redirect = await fetch(`${origin}/api/request-origin`, { redirect: 'manual' })
    assert.equal(redirect.status, 302)
    assert.equal(redirect.headers.get('location'), `http://localhost:${address.port}/away`)
    await redirect.text()
    await verifyNextStreaming(origin, releaseSlowBuild)
    if (!(await verifyRscNextBrowser(origin))) {
      t.diagnostic('Chromium is unavailable. Verified production HTML and script ordering over HTTP.')
    }
  } finally {
    try {
      await app.fiber.dispose()
    } finally {
      await Promise.all(deployments.map(({ worker }) => worker.close()))
    }
  }
})
