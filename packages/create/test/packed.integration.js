import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  access, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile,
} from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { readOptionalFile } from './read-optional-file.js'

const exec = promisify(execFile)
const workspace = fileURLToPath(new URL('../../../', import.meta.url))
const host = '127.0.0.1'
const env = { ...process.env, NEXT_TELEMETRY_DISABLED: '1' }
const cases = [
  ['http'], ['http', 'rsc'], ['rsc'], ['next'], ['micro'], ['websocket'], ['rsc', 'next'],
  ['http', 'rsc', 'next', 'micro'], ['http', 'rsc', 'next', 'micro', 'websocket'],
]

/** @param {string} cwd @param {string[]} args @param {Record<string, string | undefined>} [overrides] */
async function pnpm(cwd, args, overrides) {
  try {
    return await exec('pnpm', args, { cwd, env: { ...env, ...overrides }, timeout: 120_000, maxBuffer: 4_194_304 })
  } catch (error) {
    const { stdout, stderr } = /** @type {{ stdout?: string, stderr?: string }} */ (error)
    throw new Error(`pnpm ${args.join(' ')} failed in ${cwd}\n${stdout ?? ''}${stderr ?? ''}`, { cause: error })
  }
}

/** @param {import('node:test').TestContext} t @param {string[]} archives */
async function packedRegistry(t, archives) {
  /** @type {{ manifest: { name: string, version: string }, file: string, content: Buffer }[]} */
  const entries = []
  for (const archive of archives) {
    const { stdout } = await exec('tar', ['-xOf', archive, 'package/package.json'])
    entries.push({ manifest: JSON.parse(stdout), file: basename(archive), content: await readFile(archive) })
  }
  const configured = process.env.npm_config_registry ?? process.env.NPM_CONFIG_REGISTRY
    ?? (await pnpm(workspace, ['config', 'get', 'registry'])).stdout.trim()
  const upstream = new URL(configured)
  if (!upstream.pathname.endsWith('/')) upstream.pathname += '/'
  const published = '2020-01-01T00:00:00.000Z'
  const server = createHttpServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', registry).pathname).slice(1)
    const tarball = entries.find(entry => 'tarballs/' + entry.file === path)
    if (tarball) {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(tarball.content)
      return
    }
    const entry = entries.find(({ manifest }) => path === manifest.name || path.startsWith(manifest.name + '/'))
    if (!entry) {
      response.writeHead(307, { Location: new URL((request.url ?? '/').slice(1), upstream).href }).end()
      return
    }
    const { name, version } = entry.manifest
    const manifest = {
      ...entry.manifest,
      dist: {
        tarball: new URL('tarballs/' + entry.file, registry).href,
        integrity: 'sha512-' + createHash('sha512').update(entry.content).digest('base64'),
      },
    }
    const metadata = path === name ? {
      name, 'dist-tags': { latest: version }, versions: { [version]: manifest }, time: { [version]: published },
    } : path === name + '/latest' || path === name + '/' + version ? manifest : undefined
    response.writeHead(metadata ? 200 : 404, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(metadata ?? {}))
  })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const registry = `http://${host}:${address.port}/`
  return { registry, upstream: upstream.href }
}

/**
 * @typedef {{ dependencies?: Record<string, InstalledPackage>,
 *   optionalDependencies?: Record<string, InstalledPackage> }} InstalledPackage
 * @param {InstalledPackage} tree
 * @param {RegExp} matcher
 * @param {string[]} [ancestors]
 * @returns {string[][]}
 */
function installedPaths(tree, matcher, ancestors = []) {
  const dependencies = { ...tree.dependencies, ...tree.optionalDependencies }
  return Object.entries(dependencies).flatMap(([name, installed]) => {
    const path = [...ancestors, name]
    return matcher.test(name) ? [path] : installedPaths(installed, matcher, path)
  })
}

/**
 * Reserve distinct local ports together and release them just before launching the application.
 * @param {number} count
 */
async function freePorts(count) {
  const servers = Array.from({ length: count }, () => createServer())
  try {
    await Promise.all(servers.map(server => {
      server.listen(0, host)
      return once(server, 'listening')
    }))
    return servers.map(server => {
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      return address.port
    })
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
  }
}

/** @param {number} port */
async function connects(port) {
  const socket = connect({ host, port })
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(1_000) })
    return true
  } catch {
    return false
  } finally {
    socket.destroy()
  }
}

/** @param {() => Promise<boolean>} check @param {string} description @param {number} [timeoutMs] */
async function waitFor(check, description, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(50)
  }
  assert.fail('Timed out waiting for ' + description)
}

/** @param {string} url */
async function openEcho(url) {
  const socket = new WebSocket(url)
  const signal = AbortSignal.timeout(5_000)
  try {
    await once(socket, 'open', { signal })
    const message = once(socket, 'message', { signal })
    socket.send('websocket round trip')
    assert.equal((await message)[0].data, 'websocket round trip')
    return socket
  } catch (error) {
    socket.close()
    throw error
  }
}

/** @param {string} url */
async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  assert.equal(response.status, 200, url)
  return response
}

/** @param {string} cwd */
async function currentRelease(cwd) {
  const entry = await readFile(join(cwd, 'dist/ainess.config.js'), 'utf8')
  const release = entry.match(/from '\.\/(releases\/build-[A-Za-z0-9]+)\/server\/ainess\.config\.js'/)?.[1]
  assert.ok(release)
  return join(cwd, 'dist', release)
}

/** @param {string} project */
async function nextDeclarations(project) {
  const declarations = await readFile(join(project, 'next-env.d.ts'), 'utf8')
  const typeImports = [...declarations.matchAll(/import "([^"]+)"/g)].map(([, path]) => path)
  assert.ok(typeImports.some(path => path.endsWith('/types/routes.d.ts')))
  await Promise.all(typeImports.map(path => access(join(project, path))))
  return declarations
}

/**
 * @param {string} cwd
 * @param {string[]} templates
 * @param {string} preload
 * @param {string} command
 * @param {{ revision?: number, healthStatus?: 404 | 503, whileRunning?: (base: string) => Promise<void> }} [options]
 */
async function checkApp(cwd, templates, preload, command, { revision, healthStatus, whileRunning } = {}) {
  const [httpPort, microPort, registryPort, websocketPort] = await freePorts(4)
  const base = `http://${host}:${httpPort}`
  const hasHttp = templates.some(template => ['http', 'rsc', 'next'].includes(template))
  const hasMicro = templates.includes('micro')
  const hasWebsocket = templates.includes('websocket')
  const ports = [
    ...(hasHttp ? [httpPort] : []),
    ...(hasMicro ? [microPort, registryPort] : []),
    ...(hasWebsocket && !hasHttp ? [websocketPort] : []),
  ]
  const pidFile = join(cwd, command + '.pid')
  const overrides = {
    HTTP_HOST: host, HTTP_PORT: String(httpPort),
    MICRO_HOST: host, MICRO_PORT: String(microPort),
    REGISTRY_HOST: host, REGISTRY_PORT: String(registryPort), REGISTRY_LISTEN: 'true',
    WEBSOCKET_HOST: host, WEBSOCKET_PORT: String(websocketPort),
  }
  const envFile = join(cwd, command + '.env')
  await rm(pidFile, { force: true })
  await writeFile(envFile, Object.entries(overrides).map(([name, value]) => name + '=' + value).join('\n') + '\n')
  const options = [process.env.NODE_OPTIONS, '--import=' + pathToFileURL(preload).href].filter(Boolean).join(' ')
  /** @type {NodeJS.ProcessEnv} */
  const appEnv = { ...env, NODE_OPTIONS: options, AINESS_CREATOR_TEST_PID: pidFile }
  for (const name of Object.keys(overrides)) delete appEnv[name]
  const child = spawn('pnpm', ['run', '--', command, '--env-file', basename(envFile)], {
    cwd,
    env: appEnv,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', chunk => { logs += String(chunk) })
  child.stderr.on('data', chunk => { logs += String(chunk) })
  child.on('error', error => { logs += String(error) })
  /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })))
  let runtimePid = 0
  let runtimeConfig = ''
  /** @type {WebSocket | undefined} */
  let socket
  try {
    await waitFor(async () => {
      assert.equal(child.exitCode, null, logs)
      assert.equal(child.signalCode, null, logs)
      const launch = await readOptionalFile(pidFile)
      if (!launch) return false
      const info = JSON.parse(launch)
      runtimePid = info.pid
      runtimeConfig = resolve(cwd, info.config)
      if (runtimePid <= 0 || !(await Promise.all(ports.map(connects))).every(Boolean)) return false
      if (!templates.includes('next')) return true
      // Next can bind its port before the shared listener is ready to serve the application.
      const readiness = await fetch(base, { method: 'HEAD', signal: AbortSignal.timeout(15_000) })
      if (readiness.status === 503) return false
      assert.equal(readiness.status, 200, logs)
      return true
    }, 'CLI and listeners', command === 'dev' ? 60_000 : undefined)

    if (templates.includes('http')) {
      if (healthStatus) {
        const health = await fetch(base + '/api/health', { signal: AbortSignal.timeout(5_000) })
        assert.equal(health.status, healthStatus)
        await health.text()
        assert.deepEqual(await (await get(base + '/api/ping')).json(), { pong: true })
      } else {
        assert.deepEqual(await (await get(base + '/api/health')).json(), { ok: true, ...(revision && { revision }) })
      }
      const removed = await fetch(base + '/api/retired', { signal: AbortSignal.timeout(5_000) })
      assert.equal(removed.status, 404)
      await removed.text()
    }
    if (templates.includes('rsc')) {
      const html = await (await get(base + '/rsc')).text()
      assert.match(html, /Ainess RSC/)
      if (revision) assert.match(html, /RSC revision 2/)
      const asset = html.match(/\/_ainess\/web\/[^"'\s]+\/client\/site\.js/)?.[0]
      assert.ok(asset)
      const script = await get(base + asset)
      assert.ok((await script.text()).length > 0)
    }
    if (templates.includes('next')) {
      const html = await (await get(base)).text()
      assert.match(html, /Ainess Next\.js/)
      if (revision) assert.match(html, /Next\.js revision 2/)
      assert.doesNotMatch(logs, /Invalid next\.config\.mjs options detected/)
    }
    if (hasMicro) {
      const { stdout } = await pnpm(cwd, ['check:rpc', 'micro round trip'], overrides)
      assert.equal(stdout.trim(), 'micro round trip')
    }
    if (hasWebsocket) socket = await openEcho(`ws://${host}:${hasHttp ? httpPort : websocketPort}/ws/echo`)
    const release = command === 'dev' ? dirname(dirname(runtimeConfig)) : await currentRelease(cwd)
    assert.equal(runtimeConfig, command === 'dev'
      ? join(release, 'server', 'ainess.config.js')
      : join(cwd, 'dist/ainess.config.js'))
    if (command === 'dev') {
      const published = await currentRelease(cwd).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      assert.notEqual(release, published)
    }
    const sample = join(release, 'server/models/app.model.js')
    if (healthStatus) await assert.rejects(access(sample), { code: 'ENOENT' })
    else await access(sample)
    if (templates.includes('rsc')) await access(join(release, 'rsc/web-manifest.json'))
    if (templates.includes('next')) {
      if (command === 'dev') {
        await access(join(release, 'next/.next/dev/types/routes.d.ts'))
        const { stdout } = await pnpm(cwd, ['exec', 'tsc', '-p', join(release, 'next/tsconfig.next.json'),
          '--listFilesOnly'])
        const files = stdout.split(/\r?\n/)
        assert.ok(files.some(path => path.endsWith('/next/.next/dev/types/routes.d.ts')))
        assert.ok(!files.some(path => path.endsWith('/next-env.d.ts')))
      } else {
        await access(join(release, 'next/.next/BUILD_ID'))
        await nextDeclarations(join(release, 'next'))
      }
    }
    await whileRunning?.(base)

    const websocketClosed = socket && once(socket, 'close', { signal: AbortSignal.timeout(10_000) })
    process.kill(runtimePid, 'SIGTERM')
    const [exit, websocketExit] = await Promise.all([
      Promise.race([closed, delay(15_000, null, { ref: false })]),
      websocketClosed,
    ])
    assert.deepEqual(exit, { code: 0, signal: null }, logs)
    if (websocketExit) assert.equal(websocketExit[0].code, 1001)
    assert.deepEqual(await Promise.all(ports.map(connects)), ports.map(() => false))
  } catch (error) {
    throw new Error(`${command} failed:\n${logs}`, { cause: error })
  } finally {
    socket?.close()
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const pid = process.platform === 'win32' ? child.pid : -child.pid
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        if ((/** @type {NodeJS.ErrnoException} */ (error)).code !== 'ESRCH') throw error
      }
      await closed
    }
  }
}

test('a packed creator generates projects that install, build, serve requests, and stop', { timeout: 720_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ainess-create-packed-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await pnpm(workspace, ['-r', 'pack', '--pack-destination', root])
  const archives = (await readdir(root)).filter(name => name.endsWith('.tgz')).map(name => join(root, name))
  const creatorArchive = archives.find(path => basename(path).startsWith('ainess-create-'))
  const cliArchive = archives.find(path => basename(path).startsWith('ainess-cli-'))
  assert.ok(creatorArchive)
  assert.ok(cliArchive)
  const { stdout: cliFiles } = await exec('tar', ['-tf', cliArchive])
  assert.deepEqual(cliFiles.split(/\r?\n/).filter(path => path.startsWith('package/dist/')).sort(), [
    'package/dist/cli.js', 'package/dist/servers.js',
  ])
  const { registry, upstream } = await packedRegistry(t, archives)
  const npmrc = `registry=${upstream}\n@ainess:registry=${registry}\n`
  const tools = join(root, 'installed-creator')
  const preload = join(root, 'record-pid.mjs')
  await mkdir(tools)
  await writeFile(join(tools, '.npmrc'), npmrc)
  await writeFile(join(tools, 'pnpm-workspace.yaml'), 'allowBuilds:\n  esbuild: false\n')
  await writeFile(join(tools, 'package.json'), JSON.stringify({
    private: true,
    dependencies: { '@ainess/create': 'file:' + creatorArchive, '@ainess/cli': 'latest', '@ainess/rsc-build': 'latest' },
  }))
  await writeFile(preload, `import { renameSync, writeFileSync } from 'node:fs'
import { sep } from 'node:path'

const starter = ['@ainess', 'app-start', 'dist', 'cli.js'].join(sep)
if (process.env.AINESS_CREATOR_TEST_PID && process.argv[1]?.endsWith(starter)) {
  const file = process.env.AINESS_CREATOR_TEST_PID
  const config = process.argv[process.argv.indexOf('--config-file') + 1]
  writeFileSync(file + '.tmp', JSON.stringify({ pid: process.pid, config }))
  renameSync(file + '.tmp', file)
}
`)
  await pnpm(tools, ['install', '--no-frozen-lockfile'])
  const { stdout: fullHelp } = await pnpm(tools, ['exec', 'ainess', '--help'])
  for (const name of ['start', 'registry', 'config-center']) assert.match(fullHelp, new RegExp('^\\s+' + name + '\\b', 'm'))
  const { stdout: toolGraph } = await pnpm(tools, ['list', '--prod', '--depth', 'Infinity', '--json'])
  /** @type {InstalledPackage[]} */
  const toolPackages = JSON.parse(toolGraph)
  assert.deepEqual(toolPackages.flatMap(app => installedPaths(app, /^@ainess\/framework$/)), [])
  const { stdout: rscHelp } = await pnpm(tools, ['exec', 'ainess-rsc', '--help'])
  assert.match(rscHelp, /ainess-rsc build <config-file>/)
  assert.match(rscHelp, /ainess-rsc verify <artifact-directory>/)
  await exec(process.execPath, ['--input-type=module', '-e',
    "import { createProject } from '@ainess/create'; if (typeof createProject !== 'function') process.exitCode = 1"],
  { cwd: tools, timeout: 10_000 })

  for (const templates of cases) {
    await t.test(templates.join(','), { timeout: 240_000 }, async project => {
      const cwd = join(root, templates.join('-') + '-app')
      await pnpm(tools, ['exec', 'create-ainess', cwd, '--template', templates.join(',')], {
        npm_config_registry: registry,
      })
      await access(join(cwd, '.gitignore'))
      if (templates.join(',') === 'micro') {
        const manifestFile = join(cwd, 'package.json')
        const manifest = JSON.parse(await readFile(manifestFile, 'utf8'))
        manifest.name = 'renamed-micro-package'
        await writeFile(manifestFile, JSON.stringify(manifest, null, 2) + '\n')
      }
      await writeFile(join(cwd, '.npmrc'), npmrc)
      await pnpm(cwd, ['install', '--no-frozen-lockfile'])
      if (templates.join(',') === 'next') {
        // Some pnpm installs create this settings-only file for standalone applications.
        await writeFile(join(cwd, 'pnpm-workspace.yaml'), 'allowBuilds:\n  esbuild: false\n', { flag: 'wx' }).catch(error => {
          if (error.code !== 'EEXIST') throw error
        })
        const configuration = join(cwd, 'next.config.mjs')
        const source = await readFile(configuration, 'utf8')
        await project.test('builds with the workspace parent as the Next root', async () => {
          try {
            await writeFile(configuration, source.replace("new URL('./', import.meta.url)",
              "new URL('../', import.meta.url)"))
            await pnpm(cwd, ['build'])
            const release = await currentRelease(cwd)
            const path = join(release, 'next/.next/required-server-files.json')
            const { config } = JSON.parse(await readFile(path, 'utf8'))
            assert.equal(await realpath(config.turbopack.root), await realpath(root))
          } finally {
            await writeFile(configuration, source)
          }
        })
        await project.test('maps nested workspace roots and leaves external runtime files external', async () => {
          const workspace = join(root, 'workspace')
          const app = join(workspace, 'apps/web')
          const release = join(app, 'dist/releases/build-root')
          const nextConfig = join(app, 'next.config.mjs')
          const external = join(root, 'external-runtime.json')
          await mkdir(release, { recursive: true })
          await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
          await writeFile(nextConfig, `import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../../', import.meta.url))
export default { turbopack: { root }, outputFileTracingRoot: root }
`)
          const script = pathToFileURL(join(cwd, 'scripts/prepare-next.mjs')).href
          const { prepareNextProject } = await import(script)
          const staged = await prepareNextProject(await realpath(app), await realpath(release), false)
          const { default: options } = await import(pathToFileURL(join(staged, 'next.config.mjs')).href)
          const config = await options()
          assert.equal(await realpath(config.turbopack.root), await realpath(workspace))
          assert.equal(await realpath(config.outputFileTracingRoot), await realpath(workspace))

          const nextRelease = join(app, 'dist/releases/build-next')
          await mkdir(nextRelease)
          await writeFile(external, '"runtime input"')
          await writeFile(nextConfig, `import { readFileSync } from 'node:fs'
export default { env: { INPUT: readFileSync(${JSON.stringify(await realpath(external))}, 'utf8') } }
`)
          const nextStage = await prepareNextProject(await realpath(app), await realpath(nextRelease), false)
          const copied = await readdir(join(nextStage, '.ainess-config'), { recursive: true })
          assert.ok(!copied.some(path => path.endsWith('external-runtime.json')))

          const localRelease = join(app, 'dist/releases/build-local')
          const outerInput = join(workspace, 'outer-workspace.json')
          await mkdir(localRelease)
          await writeFile(outerInput, '"outer workspace input"')
          await writeFile(join(app, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
          await writeFile(nextConfig, `import { readFileSync } from 'node:fs'
export default { env: { INPUT: readFileSync(${JSON.stringify(await realpath(outerInput))}, 'utf8') } }
`)
          const localStage = await prepareNextProject(await realpath(app), await realpath(localRelease), false)
          const localFiles = await readdir(join(localStage, '.ainess-config'), { recursive: true })
          assert.ok(!localFiles.some(path => path.endsWith('outer-workspace.json')))
        })
        await project.test('recognizes an app workspace declared with YAML flow style or merge keys', async () => {
          const workspace = join(root, 'yaml-workspace')
          const app = join(workspace, 'apps/web')
          await mkdir(app, { recursive: true })
          await writeFile(join(workspace, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
          await writeFile(join(app, 'next.config.mjs'), 'export default {}\n')
          const script = pathToFileURL(join(cwd, 'scripts/prepare-next.mjs')).href
          const { prepareNextProject } = await import(script)
          const manifests = {
            flow: '# app workspace\n{ "packages": ["packages/*"] }\n',
            merge: 'defaults: &workspace\n  packages: [packages/*]\n<<: *workspace\n',
          }
          for (const [variant, manifest] of Object.entries(manifests)) {
            const release = join(app, 'dist/releases', `build-${variant}`)
            await mkdir(release, { recursive: true })
            await writeFile(join(app, 'pnpm-workspace.yaml'), manifest)
            const staged = await prepareNextProject(await realpath(app), await realpath(release), false)
            assert.deepEqual(await readdir(join(staged, '.ainess-config')), ['next.config.mjs'], variant)
          }
        })
        await project.test('preserves the real location of linked Next config modules in a release', {
          skip: process.platform === 'win32',
        }, async () => {
          const workspace = join(root, 'linked-next-config')
          const app = join(workspace, 'web')
          const release = join(app, 'dist/releases/build-linked')
          const config = join(workspace, 'configuration')
          const shared = join(workspace, 'shared')
          await Promise.all([release, config, shared].map(directory => mkdir(directory, { recursive: true })))
          await writeFile(join(config, 'next.config.mjs'), 'export { default } from "./adapter.mjs"\n')
          await writeFile(join(shared, 'adapter.mjs'), 'export { default } from "./settings.mjs"\n')
          const settings = join(shared, 'settings.mjs')
          await writeFile(settings, 'export default { env: { MESSAGE: "from the release" } }\n')
          await symlink('../configuration/next.config.mjs', join(app, 'next.config.mjs'), 'file')
          await symlink('../shared/adapter.mjs', join(config, 'adapter.mjs'), 'file')
          const script = pathToFileURL(join(cwd, 'scripts/prepare-next.mjs')).href
          const { prepareNextProject } = await import(script)
          const staged = await prepareNextProject(await realpath(app), await realpath(release), false)
          await writeFile(settings, 'throw new Error("read from the original workspace")\n')
          const { default: options } = await import(pathToFileURL(join(staged, 'next.config.mjs')).href)
          assert.deepEqual((await options()).env, { MESSAGE: 'from the release' })
        })
        await project.test('keeps explicitly imported sibling configuration with its release', async () => {
          const settings = join(root, 'shared-settings/next-settings.mjs')
          const data = join(root, 'shared-settings/runtime.json')
          const asset = join(cwd, 'public/release.txt')
          await mkdir(dirname(asset))
          await mkdir(dirname(settings))
          await writeFile(asset, 'published asset')
          await writeFile(data, JSON.stringify({ poweredByHeader: false }))
          await writeFile(join(dirname(settings), 'unrelated-input.txt'), 'not referenced by the config')
          await writeFile(settings, `import { readFileSync } from 'node:fs'
export const settings = JSON.parse(readFileSync(new URL('./runtime.json', import.meta.url), 'utf8'))
`)
          await writeFile(configuration, "import { settings } from '../shared-settings/next-settings.mjs'\n"
            + source.replace('function config()', 'function config(phase)')
              .replace('return {', "return {\n    poweredByHeader: phase === 'phase-production-server'"
                + ' ? settings.poweredByHeader : true,'))
          await pnpm(cwd, ['build'])
          const entry = join(cwd, 'dist/ainess.config.js')
          const publication = await readFile(entry, 'utf8')
          const release = await currentRelease(cwd)
          const snapshot = await readdir(join(release, 'next/.ainess-config'), { recursive: true })
          assert.ok(!snapshot.some(path => path.endsWith('unrelated-input.txt')))
          /** @param {string} base */
          const checkNextRelease = async base => {
            assert.equal(await (await get(base + '/release.txt')).text(), 'published asset')
            const page = await get(base)
            assert.equal(page.headers.get('x-powered-by'), null)
            await page.text()
          }
          await checkApp(cwd, templates, preload, 'start', { async whileRunning(base) {
            await checkNextRelease(base)
            await writeFile(asset, 'changed worktree asset')
            await writeFile(data, JSON.stringify({ poweredByHeader: true }))
            await writeFile(settings, "throw new Error('invalid project Next settings')\n"
              + 'export const settings = {}\n')
            await assert.rejects(pnpm(cwd, ['build']), /invalid project Next settings/)
            assert.equal(await readFile(entry, 'utf8'), publication)
            await checkNextRelease(base)
          } })
          await checkApp(cwd, templates, preload, 'start', { whileRunning: checkNextRelease })
          await writeFile(settings, 'export const settings = { poweredByHeader: true }\n')
        })
      }
      if (templates.join(',') === 'rsc,next') {
        const entry = join(cwd, 'dist/ainess.config.js')
        const page = join(cwd, 'src/app/page.tsx')
        const initial = await readFile(page, 'utf8')
        await checkApp(cwd, templates, preload, 'dev', { async whileRunning(base) {
          await assert.rejects(access(entry), { code: 'ENOENT' })
          const devDeclarations = join(cwd, 'next-env.d.ts')
          const declarations = await readFile(devDeclarations, 'utf8')
          await writeFile(page, initial.replace('Ainess Next.js', 'Ainess Next.js development edit'))
          await waitFor(async () => (await (await get(base)).text()).includes('Ainess Next.js development edit'),
            'Next development source edit')
          await Promise.all([
            exec(process.execPath, ['--input-type=module', '-e', `
              import { build } from './scripts/build.mjs'
              await build({ next: false, rsc: false, signal: new AbortController().signal })
            `], { cwd, env, timeout: 120_000 }),
            pnpm(cwd, ['build:next']),
          ])
          const production = await currentRelease(cwd)
          await nextDeclarations(join(production, 'next'))
          await access(join(production, 'rsc/web-manifest.json'))
          assert.equal(await readFile(devDeclarations, 'utf8'), declarations)
        } })
      }
      const retired = join(cwd, 'src/controllers/api/retired.controller.ts')
      const rebuild = templates.length === 1 && templates[0] === 'http'
      if (rebuild) {
        await copyFile(join(cwd, 'src/controllers/api/health.controller.ts'), retired)
        const services = join(cwd, 'src/services')
        await mkdir(services)
        await writeFile(join(services, 'clock.service.mts'), `import { defineService } from '@ainess/framework'
export default defineService('clock', { setup() { return { now: (): number => 42 } } })
`)
      }
      if (templates.length === 1 && templates[0] === 'micro') {
        const services = join(cwd, 'src/services')
        await mkdir(services, { recursive: true })
        await writeFile(join(services, 'server-status.service.mts'), `import { defineService } from '@ainess/framework'
export default defineService('serverStatus', {
  inject: ['models'],
  setup({ models }) { return { models } },
})
`)
      }
      await pnpm(cwd, ['build', ...(templates.join(',') === 'rsc,next' ? ['--rsc', '--next'] : [])])
      if (rebuild) {
        await access(join(await currentRelease(cwd), 'server/services/clock.service.mjs'))
        await exec(process.execPath, ['--input-type=module', '-e', `
          import assert from 'node:assert/strict'
          import app from './dist/ainess.config.js'
          const running = await app.start()
          try {
            assert.equal(running.ctx.clock.now(), 42)
          } finally {
            await running.stop()
          }
        `], { cwd, env: { ...env, HTTP_PORT: '0' }, timeout: 10_000 })
        const entry = join(cwd, 'dist/ainess.config.js')
        const publication = await readFile(entry, 'utf8')
        const server = join(cwd, 'dist/releases')
        const releases = await readdir(server)
        await writeFile(retired, "const invalid: number = 'wrong type'\nexport default invalid\n")
        await assert.rejects(pnpm(cwd, ['build']), /TS2322/)
        assert.equal(await readFile(entry, 'utf8'), publication)
        await unlink(retired)
        const tsconfigFile = join(cwd, 'tsconfig.json')
        const original = await readFile(tsconfigFile, 'utf8')
        const withoutEmit = JSON.parse(original)
        withoutEmit.compilerOptions.noEmit = true
        await writeFile(tsconfigFile, JSON.stringify(withoutEmit))
        await assert.rejects(pnpm(cwd, ['build']), /ENOENT.*ainess\.config\.js/)
        assert.equal(await readFile(entry, 'utf8'), publication)
        assert.deepEqual(await readdir(server), releases)
        await writeFile(tsconfigFile, original)
        await Promise.all([pnpm(cwd, ['build']), pnpm(cwd, ['build'])])
        const published = (await readdir(server)).filter(release => !releases.includes(release))
        assert.equal(published.length, 2)
        await Promise.all(published.map(release => access(join(server, release, 'server/ainess.config.js'))))
        const active = await currentRelease(cwd)
        assert.ok(published.some(release => join(server, release) === active))
      }
      if (templates.length === 5) {
        const entry = join(cwd, 'dist/ainess.config.js')
        const original = await readFile(entry, 'utf8')
        const release = await currentRelease(cwd)
        const declarations = await nextDeclarations(join(release, 'next'))
        const versions = await readdir(join(cwd, 'dist/releases'))
        const home = join(cwd, 'src/view/Home.tsx')
        const nextPage = join(cwd, 'src/app/page.tsx')
        const model = join(cwd, 'src/models/app.model.ts')
        const originalHome = await readFile(home, 'utf8')
        try {
          await writeFile(home, 'export default function Home(\n')
          await assert.rejects(pnpm(cwd, ['build']), /TS1005/)
          assert.equal(await readFile(entry, 'utf8'), original)
          assert.deepEqual(await readdir(join(cwd, 'dist/releases')), versions)
          assert.equal(await nextDeclarations(join(release, 'next')), declarations)
        } finally {
          await writeFile(home, originalHome)
        }
        await Promise.all(['build:server', 'build:rsc', 'build:next'].map(part => pnpm(cwd, ['run', part])))
        assert.equal(await currentRelease(cwd), release)
        assert.equal(await nextDeclarations(join(release, 'next')), declarations)
        await assert.rejects(access(join(cwd, 'next-env.d.ts')), { code: 'ENOENT' })
        const artifacts = join(cwd, 'dist/artifacts')
        const drafts = await Promise.all((await readdir(artifacts)).map(async directory => {
          const [component] = await readdir(join(artifacts, directory))
          if (component === 'next') await nextDeclarations(join(artifacts, directory, component))
          return component
        }))
        assert.deepEqual(drafts.sort(), ['next', 'rsc', 'server'])
        await checkApp(cwd, templates, preload, 'start', { async whileRunning(base) {
          await Promise.all([
            writeFile(home, originalHome.replace('Ainess RSC', 'Ainess RSC revision 2')),
            readFile(nextPage, 'utf8').then(source => writeFile(nextPage, source.replace('Ainess Next.js',
              'Ainess Next.js revision 2'))),
            readFile(model, 'utf8').then(source => writeFile(model, source.replace('ok: true', 'ok: true, revision: 2'))),
          ])
          await pnpm(cwd, ['build'])
          assert.deepEqual(await (await get(base + '/api/health')).json(), { ok: true })
          assert.match(await (await get(base + '/rsc')).text(), /<h1>Ainess RSC<\/h1>/)
          assert.match(await (await get(base)).text(), /<h1>Ainess Next\.js<\/h1>/)
        } })
        const replacement = await currentRelease(cwd)
        assert.notEqual(replacement, release)
        await Promise.all([release, replacement].flatMap(directory => [
          access(join(directory, 'server/ainess.config.js')),
          access(join(directory, 'rsc/web-manifest.json')),
          access(join(directory, 'next/.next/BUILD_ID')),
        ]))
        await checkApp(cwd, templates, preload, 'start', { revision: 2 })
        return
      }
      await checkApp(cwd, templates, preload, 'start')
      const pureHttp = templates.join(',') === 'http'
      const pureRsc = templates.join(',') === 'rsc'
      if (pureRsc) {
        await project.test('the build function publishes the selected RSC application', async () => {
          const entry = join(cwd, 'dist/ainess.config.js')
          const original = await readFile(entry, 'utf8')
          const previous = await currentRelease(cwd)
          try {
            await exec(process.execPath, ['--input-type=module', '-e', `
              import { build } from './scripts/build.mjs'
              await build({ signal: new AbortController().signal })
            `], { cwd, env, timeout: 60_000 })
            const release = await currentRelease(cwd)
            assert.notEqual(release, previous)
            await access(join(release, 'rsc/web-manifest.json'))
            await checkApp(cwd, templates, preload, 'start')
          } finally {
            await writeFile(entry, original)
          }
        })
        await project.test('keeps the published application if the RSC build emits no manifest', async () => {
          const entry = join(cwd, 'dist/ainess.config.js')
          const original = await readFile(entry, 'utf8')
          const compiler = join(cwd, 'scripts/build-rsc.mjs')
          const script = await readFile(compiler, 'utf8')
          const releases = await readdir(join(cwd, 'dist/releases'))
          try {
            await writeFile(compiler, 'export {}\n')
            await assert.rejects(pnpm(cwd, ['build']), /ENOENT.*web-manifest\.json/)
            assert.equal(await readFile(entry, 'utf8'), original)
            assert.deepEqual(await readdir(join(cwd, 'dist/releases')), releases)
          } finally {
            await Promise.all([writeFile(compiler, script), writeFile(entry, original)])
          }
        })
      }
      if (pureHttp || templates.join(',') === 'http,rsc') {
        await project.test('starts other routes after removing the sample Model and health controller', async () => {
          const entry = join(cwd, 'dist/ainess.config.js')
          const original = await readFile(entry, 'utf8')
          await unlink(join(cwd, 'src/models/app.model.ts'))
          await writeFile(join(cwd, 'src/controllers/api/ping.controller.ts'), `import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'

const ping: HttpControllerModule = () => ({
  method: 'GET',
  middlewares: [defineController(() => ({ pong: true }))],
})

export default ping
`)
          try {
            await pnpm(cwd, ['build'])
            await checkApp(cwd, templates, preload, 'start', { healthStatus: 503 })
            await unlink(join(cwd, 'src/controllers/api/health.controller.ts'))
            await pnpm(cwd, ['build'])
            await checkApp(cwd, templates, preload, 'start', { healthStatus: 404 })
          } finally {
            // The production-only install check still uses the original deployable release.
            await writeFile(entry, original)
          }
        })
      }
      if (pureHttp || pureRsc) {
        const description = pureHttp ? 'starts HTTP without Registry or Config Center packages'
          : 'starts RSC without the Ainess build toolchain'
        await project.test('production install ' + description, async () => {
          await rm(join(cwd, 'node_modules'), { recursive: true })
          await pnpm(cwd, ['install', '--prod', '--frozen-lockfile'])
          const help = await pnpm(cwd, ['run', '--', 'start', '--help'])
          assert.match(help.stdout, /--env-file <file>/)
          await checkApp(cwd, templates, preload, 'start')
          const { stdout } = await pnpm(cwd, ['list', '--prod', '--depth', 'Infinity', '--json'])
          /** @type {InstalledPackage[]} */
          const installed = JSON.parse(stdout)
          const unwanted = pureHttp
            ? /^@ainess\/(?:cli|config-center-[\w-]+|micro|registry-[\w-]+|rpc)$/
            : /^(?:@ainess\/rsc-(?:site-build|build)|oxc-parser)$/
          assert.deepEqual(installed.flatMap(app => installedPaths(app, unwanted)), [])
          if (pureRsc) {
            // React's Webpack peer can bring its own optional esbuild peer into the lockfile.
            const upstream = ['react-server-dom-webpack', 'webpack', 'minimizer-webpack-plugin', 'esbuild']
            for (const path of installed.flatMap(app => installedPaths(app, /^esbuild$/))) {
              assert.deepEqual(path.slice(-upstream.length), upstream, path.join(' > '))
            }
          }
        })
      }
      if (templates.includes('next')) {
        const probe = join(cwd, 'src/app/generated-types-probe.ts')
        await writeFile(probe, "export type Route = PageProps<'/'>\n")
        try {
          await pnpm(cwd, ['exec', 'tsc', '-p', 'tsconfig.next.json'])
        } finally {
          await unlink(probe)
        }
      }
    })
  }
})
