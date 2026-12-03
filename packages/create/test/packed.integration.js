import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const creator = fileURLToPath(new URL('../', import.meta.url))
const cli = fileURLToPath(new URL('../../cli/', import.meta.url))
const host = '127.0.0.1'
const env = { ...process.env, NEXT_TELEMETRY_DISABLED: '1' }
const cases = [
  ['http'], ['rsc'], ['next'], ['micro'], ['websocket'], ['rsc', 'next'],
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

/** @param {() => Promise<boolean>} check @param {string} description */
async function waitFor(check, description) {
  const deadline = Date.now() + 25_000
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

/** @param {string} cwd @param {string[]} templates @param {string} preload @param {string} command */
async function checkApp(cwd, templates, preload, command) {
  const [httpPort, microPort, registryPort, websocketPort] = await freePorts(4)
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
  await writeFile(envFile, Object.entries(overrides).map(([name, value]) => name + '=' + value).join('\n') + '\n')
  const options = [process.env.NODE_OPTIONS, '--import=' + pathToFileURL(preload).href].filter(Boolean).join(' ')
  /** @type {NodeJS.ProcessEnv} */
  const appEnv = { ...env, NODE_OPTIONS: options, AINESS_CREATOR_TEST_PID: pidFile }
  for (const name of Object.keys(overrides)) delete appEnv[name]
  const child = spawn('pnpm', ['run', '--', command, '--env-file', envFile], {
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
  /** @type {WebSocket | undefined} */
  let socket
  try {
    await waitFor(async () => {
      assert.equal(child.exitCode, null, logs)
      assert.equal(child.signalCode, null, logs)
      runtimePid = Number(await readFile(pidFile, 'utf8').catch(() => '0'))
      return runtimePid > 0 && (await Promise.all(ports.map(connects))).every(Boolean)
    }, 'CLI and listeners')

    const base = `http://${host}:${httpPort}`
    if (templates.includes('http')) {
      assert.deepEqual(await (await get(base + '/api/health')).json(), { ok: true })
      const removed = await fetch(base + '/api/retired', { signal: AbortSignal.timeout(5_000) })
      assert.equal(removed.status, 404)
      await removed.text()
    }
    if (templates.includes('rsc')) {
      const html = await (await get(base + '/rsc')).text()
      assert.match(html, /Ainess RSC/)
      const asset = html.match(/\/_ainess\/web\/[^"'\s]+\/client\/site\.js/)?.[0]
      assert.ok(asset)
      const script = await get(base + asset)
      assert.ok((await script.text()).length > 0)
    }
    if (templates.includes('next')) assert.match(await (await get(base)).text(), /Ainess Next\.js/)
    if (hasMicro) {
      const { stdout } = await pnpm(cwd, ['check:rpc', 'micro round trip'], overrides)
      assert.equal(stdout.trim(), 'micro round trip')
    }
    if (hasWebsocket) socket = await openEcho(`ws://${host}:${hasHttp ? httpPort : websocketPort}/ws/echo`)
    const entry = await readFile(join(cwd, 'dist/ainess.config.js'), 'utf8')
    const release = entry.match(/from '\.\/(server\/build-[A-Za-z0-9]+)\/ainess\.config\.js'/)?.[1]
    assert.ok(release)
    await access(join(cwd, 'dist', release, 'models/app.model.js'))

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
  const cliPack = join(root, 'cli-pack')
  await mkdir(cliPack)
  await Promise.all([
    pnpm(creator, ['pack', '--pack-destination', root]),
    pnpm(cli, ['pack', '--pack-destination', cliPack]),
  ])
  const tarballs = (await readdir(root)).filter(name => name.endsWith('.tgz'))
  assert.equal(tarballs.length, 1)
  const cliTarballs = (await readdir(cliPack)).filter(name => name.endsWith('.tgz'))
  assert.equal(cliTarballs.length, 1)
  const cliArchive = join(cliPack, cliTarballs[0])
  const tools = join(root, 'installed-creator')
  const preload = join(root, 'record-pid.mjs')
  await mkdir(tools)
  await writeFile(join(tools, 'package.json'), JSON.stringify({
    private: true,
    dependencies: { '@ainess/create': 'file:../' + tarballs[0] },
  }))
  await writeFile(preload, `import { writeFileSync } from 'node:fs'
import { sep } from 'node:path'

const cli = ['@ainess', 'cli', 'dist', 'cli.js'].join(sep)
if (process.env.AINESS_CREATOR_TEST_PID && process.argv[1]?.endsWith(cli)) {
  writeFileSync(process.env.AINESS_CREATOR_TEST_PID, String(process.pid))
}
`)
  await pnpm(tools, ['install', '--no-frozen-lockfile'])
  await exec(process.execPath, ['--input-type=module', '-e',
    "import { createProject } from '@ainess/create'; if (typeof createProject !== 'function') process.exitCode = 1"],
  { cwd: tools, timeout: 10_000 })

  for (const templates of cases) {
    await t.test(templates.join(','), { timeout: 240_000 }, async () => {
      const cwd = join(root, templates.join('-') + '-app')
      await pnpm(tools, ['exec', 'create-ainess', cwd, '--template', templates.join(',')])
      await access(join(cwd, '.gitignore'))
      const packageFile = join(cwd, 'package.json')
      const manifest = JSON.parse(await readFile(packageFile, 'utf8'))
      manifest.dependencies['@ainess/cli'] = 'file:' + cliArchive
      await writeFile(packageFile, JSON.stringify(manifest, null, 2) + '\n')
      await pnpm(cwd, ['install', '--no-frozen-lockfile'])
      const retired = join(cwd, 'src/controllers/api/retired.controller.ts')
      const rebuild = templates.length === 1 && templates[0] === 'http'
      if (rebuild) await copyFile(join(cwd, 'src/controllers/api/health.controller.ts'), retired)
      await pnpm(cwd, ['build'])
      if (rebuild) {
        const entry = join(cwd, 'dist/ainess.config.js')
        const publication = await readFile(entry, 'utf8')
        const server = join(cwd, 'dist/server')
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
        await pnpm(cwd, ['build'])
      }
      if (templates.length === 5) {
        const releases = join(cwd, 'dist/rsc/production')
        const first = (await readFile(join(releases, 'current'), 'utf8')).trim()
        await pnpm(cwd, ['run', 'build:rsc'])
        const second = (await readFile(join(releases, 'current'), 'utf8')).trim()
        assert.notEqual(first, second)
        await Promise.all([first, second].map(id => access(join(releases, id, 'web-manifest.json'))))
      }
      await checkApp(cwd, templates, preload, 'start')
      if (templates.join(',') === 'rsc,next') await checkApp(cwd, templates, preload, 'dev')
    })
  }
})
