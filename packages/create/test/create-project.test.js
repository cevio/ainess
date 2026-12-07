import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createProject } from '../dist/create-project.js'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const features = ['http', 'rsc', 'next', 'micro', 'websocket']
/** @typedef {{ version: string, dependencies?: Record<string, string>, peerDependencies?: Record<string, string> }} Release */
/** @type {Record<string, Release>} */
const latest = {
  '@ainess/app-start': { version: '2.3.4' },
  '@ainess/framework': { version: '2.1.0', peerDependencies: { '@deepseek-ai/cordis': '4.1.0' } },
  '@ainess/http-next': { version: '1.1.0', peerDependencies: { next: '^16.4.0', react: '^19.3.0 || ^20.0.0' } },
  '@ainess/rsc-client': {
    version: '0.2.0',
    peerDependencies: { react: '19.3.1', 'react-dom': '19.3.1', 'react-server-dom-webpack': '19.3.1' },
  },
  '@ainess/rsc-site-build': { version: '0.2.1', dependencies: { '@ainess/rsc-client': '^0.2.0' } },
  '@deepseek-ai/cordis': { version: '4.2.0' },
  next: { version: '17.0.0' },
  react: { version: '19.4.0' },
  'react-dom': { version: '19.4.0' },
  'react-server-dom-webpack': { version: '19.4.0' },
  '@types/react': { version: '19.3.9' },
  '@types/react-dom': { version: '19.3.9' },
}
/** @type {Record<string, Record<string, Release>>} */
const earlier = {
  '@ainess/micro': { '1.3.0': { version: '1.3.0' } },
  '@deepseek-ai/cordis': { '4.1.0': { version: '4.1.0' } },
  next: { '16.4.6': { version: '16.4.6', peerDependencies: { react: '^19.3.0', 'react-dom': '^19.3.0' } } },
  react: { '19.3.1': { version: '19.3.1' } },
  'react-dom': { '19.3.1': { version: '19.3.1' } },
  'react-server-dom-webpack': { '19.3.1': { version: '19.3.1' } },
}
/** @type {(number | 'truncated' | 'invalid-json')[]} */
const starterLatestErrors = []
/** @type {string[]} */
const registryRequests = []
let registry = ''
const server = createServer((request, response) => {
  const parts = new URL(request.url ?? '/', 'http://localhost').pathname.split('/')
  const name = decodeURIComponent(parts[2] ?? '')
  const tag = parts[3]
  registryRequests.push(name + '/' + (tag ?? ''))
  const failure = name === '@ainess/app-start' && tag === 'latest' ? starterLatestErrors.shift() : undefined
  if (failure === 'truncated') {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 64 })
    response.write('{"version":', () => response.destroy())
    return
  }
  if (failure === 'invalid-json') {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"version":')
    return
  }
  if (failure !== undefined) {
    response.writeHead(failure).end('registry unavailable')
    return
  }
  const current = latest[name] ?? { version: '1.0.0' }
  const versions = { ...earlier[name], [current.version]: current }
  const record = tag === 'latest' ? current : tag ? versions[tag] : { versions }
  response.writeHead(record ? 200 : 404, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(record ?? {}))
})
before(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  registry = `http://127.0.0.1:${address.port}/npm/`
})
after(() => new Promise(resolve => server.close(resolve)))

const sampleFiles = {
  http: ['src/controllers/api/health.controller.ts'],
  rsc: ['src/controllers/rsc/index.controller.tsx', 'src/view/layout.tsx', 'src/view/Home.tsx',
    'scripts/build-rsc.mjs', 'tsconfig.rsc.json', 'pnpm-workspace.yaml'],
  next: ['src/app/page.tsx', 'src/app/layout.tsx', 'next.config.mjs', 'tsconfig.next.json', 'next-type-references.d.ts',
    'scripts/build-next.mjs', 'scripts/prepare-next.mjs'],
  micro: ['micro-service.json', 'src/controllers/echo.rpc.ts', 'scripts/rpc-echo.mjs'],
  websocket: ['src/controllers/echo.ws.ts'],
}

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const root = await mkdtemp(join(tmpdir(), 'ainess-create-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

for (let mask = 1; mask < (1 << features.length); mask += 1) {
  const templates = features.filter((_, index) => mask & (1 << index))
  test(`generates ${templates.join(',')}`, async t => {
    const directory = join(await temporaryDirectory(t), 'test-app')
    const result = await createProject({ directory, registry, templates: [...templates].reverse() })
    assert.deepEqual(result, { directory, name: 'test-app', templates })

    const files = (await readdir(directory, { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name))
    assert.deepEqual(files.sort(), [
      '.gitignore', 'README.md', 'package.json', 'tsconfig.json',
      'scripts/build.mjs', 'scripts/build-server.mjs', 'scripts/build-components.mjs',
      'src/ainess.config.ts', 'src/models/app.model.ts',
      ...templates.flatMap(template => sampleFiles[/** @type {keyof typeof sampleFiles} */ (template)]),
    ].map(file => join(directory, file)).sort())

    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
    const tsconfig = JSON.parse(await readFile(join(directory, 'tsconfig.json'), 'utf8'))
    const config = await readFile(join(directory, 'src/ainess.config.ts'), 'utf8')
    const http = templates.includes('http')
    const rsc = templates.includes('rsc')
    const next = templates.includes('next')
    const micro = templates.includes('micro')
    const websocket = templates.includes('websocket')
    const httpHost = http || rsc || next
    assert.equal(manifest.name, 'test-app')
    assert.equal(manifest.type, 'module')
    assert.equal(manifest.private, true)
    const expectedDependencies = ['@ainess/app-start', '@ainess/framework', '@ainess/model', '@deepseek-ai/cordis']
    if (httpHost) expectedDependencies.push('@ainess/http')
    if (rsc || next) expectedDependencies.push('cross-env', 'react', 'react-dom')
    if (rsc) expectedDependencies.push('@ainess/rsc', '@ainess/rsc-client', 'react-server-dom-webpack')
    if (next) expectedDependencies.push('@ainess/http-next', 'next')
    if (micro) expectedDependencies.push('@ainess/micro', '@ainess/rpc')
    if (websocket) expectedDependencies.push('@ainess/websocket')
    assert.deepEqual(Object.keys(manifest.dependencies).sort(), expectedDependencies.sort())
    assert.equal(manifest.dependencies['@ainess/app-start'], latest['@ainess/app-start'].version)
    assert.equal(manifest.dependencies['@deepseek-ai/cordis'], '4.1.0')
    if (rsc || next) {
      assert.equal(manifest.dependencies.react, rsc ? '19.3.1' : '19.4.0')
      assert.equal(manifest.dependencies['react-dom'], manifest.dependencies.react)
    }
    if (next) assert.equal(manifest.dependencies.next, '16.4.6')
    assert.deepEqual(Object.keys(manifest.devDependencies).sort(), [
      '@types/node', 'typescript', ...(rsc || next ? ['@types/react', '@types/react-dom'] : []),
      ...(rsc ? ['@ainess/rsc-site-build'] : []), ...(next ? ['yaml'] : []),
    ].sort())
    for (const version of Object.values({ ...manifest.dependencies, ...manifest.devDependencies })) {
      assert.match(String(version), /^\d+\.\d+\.\d+$/)
    }
    const components = await import(pathToFileURL(join(directory, 'scripts/build-components.mjs')).href)
    assert.deepEqual({ next: components.next, rsc: components.rsc }, { next, rsc })
    assert.equal(manifest.scripts.build, 'node scripts/build.mjs')
    assert.equal(manifest.scripts['build:server'], rsc || next ? 'node scripts/build-server.mjs' : 'node scripts/build.mjs')
    assert.equal(tsconfig.compilerOptions.outDir, 'dist/local')
    if (rsc) {
      const script = await readFile(join(directory, 'scripts/build-rsc.mjs'), 'utf8')
      assert.equal(manifest.devDependencies['@ainess/rsc-site-build'], latest['@ainess/rsc-site-build'].version)
      assert.equal(manifest.scripts['build:rsc'], 'node scripts/build-rsc.mjs')
      assert.match(script, /import \{ buildWeb \} from '@ainess\/rsc-site-build'/)
      assert.match(script, /layout: 'src\/view\/layout\.tsx'/)
      assert.match(config, /new URL\('\.\.\/rsc\//)
    }
    if (next) {
      assert.equal(manifest.scripts['build:next'], 'node scripts/build-next.mjs')
      assert.match(config, /new URL\('\.\.\/next\//)
      assert.match(config, /dir: dev \? projectDir : nextDir/)
      const nextConfig = await readFile(join(directory, 'next.config.mjs'), 'utf8')
      assert.match(nextConfig, /distDir \? join\(dirname\(distDir\), 'tsconfig\.next\.json'\)/)
    }
    assert.match(manifest.scripts.start, /ainess-start --config-file \.\/dist\/ainess\.config\.js$/)
    assert.equal(manifest.scripts.dev, next || rsc ? 'node scripts/build.mjs --dev --' : undefined)
    assert.equal(Boolean(manifest.scripts['check:rpc']), micro)
    assert.equal(manifest.imports?.['#micro-service'], micro ? './micro-service.json' : undefined)
    if (micro) {
      const identity = JSON.parse(await readFile(join(directory, 'micro-service.json'), 'utf8'))
      const script = await readFile(join(directory, 'scripts/rpc-echo.mjs'), 'utf8')
      assert.deepEqual(identity, { name: 'test-app' })
      assert.match(script, /services: false,/)
      assert.match(script, /^ *plugins: \[$/m)
    }
    assert.ok(tsconfig.include.includes('src/models/**/*.ts'))
    assert.ok(tsconfig.include.includes('src/services/**/*.ts'))
    assert.ok(tsconfig.include.includes('src/services/**/*.mts'))
    assert.match(config, /services: new URL\('\.\/services\//)
    assert.equal(tsconfig.include.includes('src/controllers/**/*.controller.ts'), http && !rsc)
    assert.equal(tsconfig.include.includes('src/controllers/**/*.rpc.ts'), micro)
    assert.equal(tsconfig.include.includes('src/controllers/**/*.ws.ts'), websocket)
    assert.match(config, /^ *plugins: \[$/m)
    assert.match(config, /^ *entries: \[$/m)
    assert.match(config, /use\(models, \{ directory: new URL\('\.\/models\//)
    assert.deepEqual([...config.matchAll(/use\((\w+Listener)\b/g)].map(([, listener]) => listener), [
      ...(httpHost ? ['httpListener'] : []), ...(micro ? ['microListener'] : []),
      ...(websocket && !httpHost ? ['websocketListener'] : []),
    ])
    assert.equal(config.includes('use(rscClient('), rsc)
    assert.equal(config.includes("routing: 'koa-first'"), next)
    assert.equal(config.includes('use(websocketHttp)'), httpHost && websocket)
    assert.equal(config.includes('use(websocketListener,'), !httpHost && websocket)
    assert.equal(config.includes('use(http, { controllers:'), http && !rsc)
    assert.doesNotMatch(config, /models\.app(?:\.status)?/)
  })
}

test('the default template is HTTP and an empty existing directory can be used', async t => {
  const directory = join(await temporaryDirectory(t), 'new-app')
  await mkdir(directory)
  assert.deepEqual((await createProject({ directory, registry })).templates, ['http'])
})

test('rejects a Framework release that cannot read the generated service directory and arrays', async t => {
  const name = '@ainess/framework'
  const original = latest[name]
  latest[name] = { ...original, version: '1.1.0' }
  t.after(() => { latest[name] = original })

  const directory = join(await temporaryDirectory(t), 'old-framework')
  await assert.rejects(createProject({ directory, registry }), /No compatible @ainess\/framework.*>=1\.2\.0/)
  await assert.rejects(readFile(join(directory, 'package.json')), { code: 'ENOENT' })
})

test('reads the current latest tag again on the next creation', async t => {
  const root = await temporaryDirectory(t)
  const original = latest['@ainess/app-start']
  t.after(() => { latest['@ainess/app-start'] = original })
  for (const version of ['3.0.0', '3.1.0']) {
    latest['@ainess/app-start'] = { version }
    const directory = join(root, 'app-' + version)
    await createProject({ directory, registry })
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
    assert.equal(manifest.dependencies['@ainess/app-start'], version)
  }
})

test('falls back to a Next release whose React peers work with RSC', async t => {
  const current = latest.next
  t.after(() => { latest.next = current })
  latest.next = { version: '16.5.0', peerDependencies: { react: '^20.0.0', 'react-dom': '^20.0.0' } }
  const directory = join(await temporaryDirectory(t), 'new-app')
  await createProject({ directory, registry, templates: ['rsc', 'next'] })
  const { dependencies } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  assert.equal(dependencies.next, '16.4.6')
  assert.equal(dependencies.react, '19.3.1')
  assert.equal(dependencies['react-dom'], '19.3.1')
  assert.equal(dependencies['react-server-dom-webpack'], '19.3.1')
})

test('falls back to an Ainess adapter release when its latest conflicts with the selected RSC runtime', async t => {
  const name = '@ainess/http-next'
  const original = latest[name]
  earlier[name] = { [original.version]: original }
  latest[name] = { version: '2.0.0', peerDependencies: { next: '^16.4.0', react: '^20.0.0' } }
  t.after(() => {
    latest[name] = original
    delete earlier[name]
  })

  const directory = join(await temporaryDirectory(t), 'new-app')
  await createProject({ directory, registry, templates: ['rsc', 'next'] })
  const { dependencies } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  assert.equal(dependencies[name], original.version)
  assert.equal(dependencies.next, '16.4.6')
  assert.equal(dependencies.react, '19.3.1')
  assert.equal(dependencies['react-dom'], '19.3.1')
  assert.equal(dependencies['react-server-dom-webpack'], '19.3.1')
})

test('falls back to the provider required by a later adapter', async t => {
  const next = latest['@ainess/http-next']
  const http = latest['@ainess/http']
  latest['@ainess/http-next'] = { ...next, dependencies: { '@ainess/http': '^1.1.0' } }
  latest['@ainess/http'] = { version: '2.0.0' }
  earlier['@ainess/http'] = { '1.1.0': { version: '1.1.0' } }
  t.after(() => {
    latest['@ainess/http-next'] = next
    if (http === undefined) delete latest['@ainess/http']
    else latest['@ainess/http'] = http
    delete earlier['@ainess/http']
  })

  const directory = join(await temporaryDirectory(t), 'new-app')
  await createProject({ directory, registry, templates: ['next'] })
  const { dependencies } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  assert.equal(dependencies['@ainess/http'], '1.1.0')
  assert.equal(dependencies['@ainess/http-next'], next.version)
})

test('continues resolving when an adapter pins a missing exact provider release', async t => {
  const name = '@ainess/http-next'
  const original = latest[name]
  earlier[name] = { [original.version]: original }
  latest[name] = { version: '2.0.0', peerDependencies: { next: '16.4.99' } }
  t.after(() => {
    latest[name] = original
    delete earlier[name]
  })

  const directory = join(await temporaryDirectory(t), 'new-app')
  await createProject({ directory, registry, templates: ['next'] })
  const { dependencies } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  assert.equal(dependencies[name], original.version)
  assert.equal(dependencies.next, '16.4.6')
})

test('selects the Micro release required by the selected RSC runtime', async t => {
  latest['@ainess/micro'] = { version: '2.0.0' }
  latest['@ainess/rsc'] = { version: '0.1.0', peerDependencies: { '@ainess/micro': '^1.3.0' } }
  t.after(() => {
    delete latest['@ainess/micro']
    delete latest['@ainess/rsc']
  })
  const directory = join(await temporaryDirectory(t), 'new-app')
  await createProject({ directory, registry, templates: ['rsc', 'micro'] })
  const { dependencies } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  assert.equal(dependencies['@ainess/micro'], '1.3.0')
})

test('retries a transient registry response once', async t => {
  const count = registryRequests.length
  starterLatestErrors.push(503)
  const directory = join(await temporaryDirectory(t), 'new-app')
  await createProject({ directory, registry })
  assert.equal(registryRequests.slice(count).filter(request => request === '@ainess/app-start/latest').length, 2)
})

test('retries a dropped registry response body but reports malformed JSON on the first attempt', async t => {
  const root = await temporaryDirectory(t)
  const count = registryRequests.length
  starterLatestErrors.push('truncated')
  await createProject({ directory: join(root, 'recovered'), registry })
  starterLatestErrors.push('invalid-json')
  await assert.rejects(createProject({ directory: join(root, 'invalid'), registry }), error => {
    assert.ok(error instanceof Error)
    assert.ok(error.cause instanceof SyntaxError)
    return true
  })
  assert.equal(registryRequests.slice(count).filter(request => request === '@ainess/app-start/latest').length, 3)
  assert.deepEqual(await readdir(root), ['recovered'])
})

test('rejects a registry URL with credentials before fetching metadata', async t => {
  const directory = join(await temporaryDirectory(t), 'new-app')
  const address = new URL(registry)
  address.username = 'fixture'
  const fetchMetadata = t.mock.method(globalThis, 'fetch')
  await assert.rejects(createProject({ directory, registry: address.href }), /registry URL with credentials/i)
  assert.equal(fetchMetadata.mock.callCount(), 0)
})

test('a missing registry release is queried once and leaves no project', async t => {
  const count = registryRequests.length
  starterLatestErrors.push(404)
  const root = await temporaryDirectory(t)
  await assert.rejects(createProject({ directory: join(root, 'new-app'), registry }),
    /Could not read @ainess\/app-start@latest/)
  assert.equal(registryRequests.slice(count).filter(request => request === '@ainess/app-start/latest').length, 1)
  assert.deepEqual(await readdir(root), [])
})

test('validates options before creating the destination and preserves existing files', async t => {
  const root = await temporaryDirectory(t)
  const directory = join(root, 'existing-app')
  await assert.rejects(createProject({ directory, templates: ['constructor'] }), /Unknown template/)
  await assert.rejects(createProject({ directory, templates: [] }), /at least one template/)
  assert.deepEqual(await readdir(root), [])
  await mkdir(directory)
  await writeFile(join(directory, 'notes.txt'), 'keep')
  const count = registryRequests.length
  await assert.rejects(createProject({ directory, registry }), /not empty/)
  assert.equal(registryRequests.length, count)
  assert.equal(await readFile(join(directory, 'notes.txt'), 'utf8'), 'keep')
  assert.deepEqual(await readdir(directory), ['notes.txt'])
})

test('concurrent creation leaves one complete project', async t => {
  const directory = join(await temporaryDirectory(t), 'new-app')
  const results = await Promise.allSettled([
    createProject({ directory, registry, templates: ['http'] }),
    createProject({ directory, registry, templates: ['websocket'] }),
  ])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const result = results.find(result => result.status === 'fulfilled')
  const config = await readFile(join(directory, 'src/ainess.config.ts'), 'utf8')
  assert.equal(config.includes('use(websocketListener,'), result?.value.templates.includes('websocket'))
})

test('the bin accepts comma-separated templates and prints the next commands', async t => {
  const cwd = await temporaryDirectory(t)
  const help = await exec(process.execPath, [cli, '--help'], { cwd })
  assert.match(help.stdout, /websocket/)
  await assert.rejects(exec(process.execPath, [cli, 'bad-app', '--template', 'unknown'], { cwd }), /Unknown template/)
  const { stdout } = await exec(process.execPath,
    [cli, 'my-app', '--template', 'websocket,micro', '--template', 'websocket'],
    { cwd, env: { ...process.env, npm_config_registry: registry } })
  assert.match(stdout, /Created my-app \(micro, websocket\)/)
  assert.match(stdout, /pnpm install/)
  assert.match(stdout, /pnpm build/)
  assert.match(stdout, /pnpm start/)
})
