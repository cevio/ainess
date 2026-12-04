import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'

const cli = ['--', fileURLToPath(new URL('../dist/cli.js', import.meta.url))]
const cwd = new URL('./fixtures/', import.meta.url)
const exec = promisify(execFile)
const execOptions = { cwd, timeout: 3000 }

test('standalone CLI does not require an application framework dependency', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.dependencies?.['@ainess/framework'], undefined)
  assert.equal(manifest.peerDependencies?.['@ainess/framework'], undefined)
})

test('CLI displays program and subcommand help', { timeout: 5000 }, async () => {
  const help = await exec(process.execPath, [...cli, '--help'], execOptions)
  assert.match(help.stdout, /^Usage: ainess\b/m)
  assert.match(help.stdout, /^\s+start\b/m)
  assert.match(help.stdout, /^\s+registry\b/m)
  assert.match(help.stdout, /^\s+config-center\b/m)
  assert.equal(help.stderr, '')

  for (const args of [['start', '--help'], ['help', 'start']]) {
    const startHelp = await exec(process.execPath, [...cli, ...args], execOptions)
    assert.match(startHelp.stdout, /^Usage: ainess start\b/m)
    assert.match(startHelp.stdout, /--config-file <file>/)
    assert.match(startHelp.stdout, /ainess\.config\.mjs/)
    assert.match(startHelp.stdout, /--env-file <file>/)
    assert.equal(startHelp.stderr, '')
  }

  for (const args of [['registry', '--help'], ['help', 'registry']]) {
    const registryHelp = await exec(process.execPath, [...cli, ...args], execOptions)
    assert.match(registryHelp.stdout, /^Usage: ainess registry\b/m)
    assert.match(registryHelp.stdout, /--port <port>/)
    assert.match(registryHelp.stdout, /--host <host>/)
    assert.match(registryHelp.stdout, /127\.0\.0\.1/)
    assert.equal(registryHelp.stderr, '')
  }

  const configHelp = await exec(process.execPath, [...cli, 'config-center', '--help'], execOptions)
  assert.match(configHelp.stdout, /^Usage: ainess config-center\b/m)
  assert.match(configHelp.stdout, /MICRO_HOST/)
  assert.match(configHelp.stdout, /--port <port>/)
  assert.match(configHelp.stdout, /--directory <path>/)
  assert.equal(configHelp.stderr, '')
})

test('CLI rejects an omitted or invalid Registry address before listening', async () => {
  for (const { args, stderr } of [
    { args: [], stderr: /required option '--port <port>'/ },
    { args: ['--port'], stderr: /--port <port>.*argument missing/ },
    ...['', '-1', '65536', '9900x', '1.5', '1e3', '0x20', ' 9900 '].map(port => ({
      args: [`--port=${port}`], stderr: /--port <port>.*integer between 0 and 65535/,
    })),
    { args: ['--port', '0', '--host'], stderr: /--host <host>.*argument missing/ },
    { args: ['--port', '0', '--host='], stderr: /--host <host>.*non-empty/ },
    { args: ['--port', '0', '--host', '--help'], stderr: /--host <host>.*IP address or hostname/ },
  ]) {
    await assert.rejects(exec(process.execPath, [...cli, 'registry', ...args], execOptions), {
      code: 1, stdout: '', stderr,
    })
  }
})

/**
 * @param {import('node:test').TestContext} t
 * @param {string} directory
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function spawnService(t, directory, args, env) {
  const child = spawn(process.execPath, args, { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  const output = createInterface({ input: child.stdout })
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', part => { errors += part })
  t.after(async () => {
    output.close()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  })
  return {
    child,
    closed,
    firstLine: Promise.race([
      once(output, 'line').then(([line]) => /** @type {string} */ (line)),
      closed.then(([code]) => assert.fail('Service CLI exited before reporting startup (' + code + '): ' + errors)),
    ]),
  }
}

test('Registry CLI serves discovery, reports port conflicts, and releases its port on signals', {
  timeout: 10_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-cli-registry-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  const local = spawnService(t, directory, [...cli, 'registry', '--port', '0'], {
    ...process.env, MICRO_HOST: '0.0.0.0',
  })
  const line = await local.firstLine
  const bound = /^Registry listening on tcp:\/\/127\.0\.0\.1:([1-9]\d*)$/.exec(line)
  assert.ok(bound, line)
  const port = Number(bound[1])
  const client = await RegistryClient.connect({ host: '127.0.0.1', port }, { signal: t.signal })
  try {
    const service = 'com.example.orders'
    const endpoint = { host: '127.0.0.1', port: 7001 }
    await client.discovery.register({ ...endpoint, services: [service] })
    assert.deepEqual(await client.discovery.pick({ service }), endpoint)

    await assert.rejects(exec(process.execPath, [...cli, 'registry', '--port', String(port)], {
      ...execOptions, cwd: directory,
    }), { code: 1, stdout: '', stderr: /EADDRINUSE/ })

    local.child.kill('SIGINT')
    assert.deepEqual(await local.closed, [0, null])
    await assert.rejects(client.discovery.list({ service }))
  } finally {
    await client.close()
  }

  const remote = spawnService(t, directory, [...cli, 'registry', '--port', String(port), '--host', '0.0.0.0'])
  assert.equal(await remote.firstLine, `Registry listening on tcp://0.0.0.0:${port}`)
  remote.child.kill('SIGTERM')
  assert.deepEqual(await remote.closed, [0, null])
})

test('Registry CLI cancels a pending bind on SIGTERM', { timeout: 5_000 }, async t => {
  const fixture = fileURLToPath(new URL('./fixtures/registry-pending-host.mjs', import.meta.url))
  const registry = spawnService(t, tmpdir(), [
    '--import', fixture, ...cli, 'registry', '--port', '0', '--host', 'registry-pending.test',
  ])
  assert.equal(await registry.firstLine, 'resolving Registry host')
  registry.child.kill('SIGTERM')
  assert.deepEqual(await registry.closed, [0, null])
})

test('Registry CLI reports an independent startup error received after SIGTERM', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/registry-start-failure.mjs', import.meta.url))
  await assert.rejects(exec(process.execPath, ['--import', fixture, ...cli, 'registry', '--port', '0'], execOptions), {
    code: 1, stdout: '', stderr: /Independent Registry startup failure/,
  })
})

test('Config center CLI binds MICRO_HOST, serves YAML, and stops on SIGTERM', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-cli-config-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'shared.config.yaml'), 'limits: { qps: 120 }\n')
  const registry = await RegistryServer.listen({ host: '127.0.0.1', port: 0 })
  const registryClient = await RegistryClient.connect(registry.address)
  t.after(async () => {
    await registryClient.close()
    await registry.close()
  })
  const child = spawnService(t, tmpdir(), [
    ...cli, 'config-center', '--registry-port', String(registry.address.port), '--directory', directory,
  ], { ...process.env, MICRO_HOST: '127.0.0.1', MICRO_PORT: String(registry.address.port) })
  const line = await child.firstLine
  const bound = /^Config center listening on tcp:\/\/127\.0\.0\.1:([1-9]\d*)$/.exec(line)
  assert.ok(bound, line)
  const address = { host: '127.0.0.1', port: Number(bound[1]) }
  assert.deepEqual(await registryClient.discovery.pick({ service: 'config-center' }), address)

  const { RpcPeer } = await import('@ainess/rpc')
  const { configWatchMethod, decodeConfigMessages, encodeConfigWatchRequest } =
    await import('@ainess/config-center-client/protocol')
  const peer = await RpcPeer.connect(address, { signal: t.signal })
  try {
    const request = encodeConfigWatchRequest({ subscriptions: [{ namespace: 'shared', paths: [['limits', 'qps']] }] })
    const watch = decodeConfigMessages(peer.stream(configWatchMethod, request, { signal: t.signal }))
    const snapshot = await watch.next()
    assert.equal(snapshot.done, false)
    assert.equal(snapshot.value.type, 'snapshot')
    assert.deepEqual(snapshot.value.configs, [{ namespace: 'shared', values: [{ path: ['limits', 'qps'], value: 120 }] }])
    child.child.kill('SIGTERM')
    assert.deepEqual(await child.closed, [0, null])
    assert.equal(await registryClient.discovery.pick({ service: 'config-center' }), null)
  } finally {
    await peer.close()
  }
})

test('config center rejects missing directory values before contacting Registry', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-cli-missing-directory-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  for (const args of [['--directory='], ['--directory', '--help']]) {
    await assert.rejects(exec(process.execPath, [...cli, 'config-center', '--registry-port', '1', ...args], {
      ...execOptions, cwd: directory,
    }), { code: 1, stdout: '', stderr: /--directory <path>.*argument missing/ })
  }
})

test('CLI reports command and option errors before loading an app', async () => {
  for (const { args, stderr } of [
    { args: [], stderr: /Usage: ainess\b/ },
    { args: ['invalid'], stderr: /unknown command 'invalid'/ },
    { args: ['start', '--config-file'], stderr: /--config-file <file>.*argument missing/ },
    { args: ['start', '--config-file='], stderr: /--config-file <file>.*argument missing/ },
    { args: ['start', '--config-file', '--unknown'], stderr: /--config-file <file>.*argument missing/ },
    { args: ['start', '--config-file', '--'], stderr: /--config-file <file>.*argument missing/ },
    { args: ['start', '--env-file'], stderr: /--env-file <file>.*argument missing/ },
    { args: ['start', '--env-file='], stderr: /--env-file <file>.*argument missing/ },
    { args: ['start', '--env-file', '--config-file', 'local.mjs'], stderr: /--env-file <file>.*argument missing/ },
    { args: ['start', '--config', 'local.mjs'], stderr: /unknown option '--config'/ },
    { args: ['start', '--unknown'], stderr: /unknown option '--unknown'/ },
    { args: ['start', 'unexpected'], stderr: /too many arguments/ },
  ]) {
    await assert.rejects(exec(process.execPath, [...cli, ...args], execOptions), { code: 1, stderr })
  }
})

test('CLI distinguishes a help option from an explicit dash-prefixed config file', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-cli-config-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await Promise.all([
    writeFile(join(directory, 'package.json'), '{"type":"module"}'),
    writeFile(join(directory, '--help'), `
      console.log('configuration evaluated')
      export default { start() { return { stop() {} } } }
    `),
  ])
  const options = { ...execOptions, cwd: directory }

  await assert.rejects(exec(process.execPath, [...cli, 'start', '--config-file', '--help'], options), {
    code: 1, stdout: '', stderr: /--config-file <file>.*argument missing/,
  })

  const result = await exec(process.execPath, [...cli, 'start', '--config-file=--help'], options)
  assert.equal(result.stdout.trim(), 'configuration evaluated')
  assert.equal(result.stderr, '')
})

test('CLI starts the default ESM config and waits for SIGTERM cleanup', { timeout: 5000 }, async (t) => {
  const child = spawn(process.execPath, [...cli, 'start'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  const output = createInterface({ input: child.stdout })
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', (part) => { errors += part })
  t.after(async () => {
    output.close()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  })

  const [origin] = await Promise.race([
    once(output, 'line'),
    closed.then(([code]) => assert.fail(`CLI exited before binding (${code}): ${errors}`)),
  ])
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(await (await fetch(`${origin}/status`)).text(), 'ready')

  const drained = once(output, 'line')
  child.kill('SIGTERM')
  assert.deepEqual(await closed, [0, null], errors)
  assert.deepEqual(await drained, ['listener disposed'])
  await assert.rejects(fetch(`${origin}/status`))
})

/** @type {[name: string, command: string[]][]} */
const appCommands = [
  ['full CLI', [...cli, 'start']],
  ['lean starter', ['--', fileURLToPath(import.meta.resolve('@ainess/app-start/bin'))]],
]
for (const [name, command] of appCommands) {
  const config = ['--config-file', 'cleanup-unref.config.mjs']
  test(`${name} waits for application cleanup without other active handles`, { timeout: 5000 }, async t => {
    const args = [...command, ...config]
    const child = spawnService(t, fileURLToPath(cwd), args, { ...process.env, AINESS_TEST_IDLE: 'false' })
    let stdout = ''
    child.child.stdout.setEncoding('utf8').on('data', part => { stdout += part })
    assert.equal(await child.firstLine, 'application ready')
    child.child.kill('SIGTERM')
    assert.deepEqual(await child.closed, [0, null])
    assert.equal(stdout, 'application ready\ncleanup completed\n')
  })

  test(`${name} stops an idle application and waits for cleanup`, { timeout: 5000 }, async () => {
    const result = await exec(process.execPath, [...command, ...config], {
      ...execOptions, env: { ...process.env, AINESS_TEST_IDLE: 'true' },
    })
    assert.equal(result.stderr, '')
    assert.equal(result.stdout, 'application ready\ncleanup completed\n')
  })

  test(`${name} reports a stop failure that carries the startup signal reason`, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'ainess-cli-stop-error-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const framework = import.meta.resolve('@ainess/framework')
    await writeFile(join(directory, 'ainess.config.mjs'), `
      import { defineApp } from ${JSON.stringify(framework)}
      const app = defineApp({})
      export default {
        async start(options) {
          const running = await app.start(options)
          return { ...running, async stop() {
            await running.stop()
            options.signal.throwIfAborted()
          } }
        },
      }
    `)
    await assert.rejects(exec(process.execPath, command, { ...execOptions, cwd: directory }), {
      code: 1, stdout: '', stderr: /Application startup interrupted/,
    })
  })
}

test('CLI loads --env-file before evaluating the application config', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-cli-env-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const envFile = join(directory, '.env')
  await writeFile(envFile, 'AINESS_CLI_TEST_VALUE="from the file"\nAINESS_CLI_TEST_PRIORITY=from_file\n')
  const config = fileURLToPath(new URL('./fixtures/env.config.mjs', import.meta.url))
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, AINESS_CLI_TEST_PRIORITY: 'inherited' }
  delete env.AINESS_CLI_TEST_VALUE
  const options = { ...execOptions, cwd: directory, env }
  const start = [...cli, 'start', '--config-file', config]

  const withoutFile = await exec(process.execPath, start, options)
  assert.deepEqual(JSON.parse(withoutFile.stdout), { duringImport: null, duringStartup: null, priority: 'inherited' })
  assert.equal(withoutFile.stderr, '')

  for (const file of ['.env', envFile]) {
    const result = await exec(process.execPath, [...start, '--env-file', file], options)
    assert.deepEqual(JSON.parse(result.stdout), {
      duringImport: 'from the file',
      duringStartup: 'from the file',
      priority: 'inherited',
    })
    assert.equal(result.stderr, '')
  }
})

test('CLI invokes the checked application starter with its original receiver', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-cli-starter-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'ainess.config.mjs'), `
    import assert from 'node:assert/strict'
    let reads = 0
    const app = {
      get start() {
        assert.equal(++reads, 1)
        return function () {
          assert.equal(this, app)
          return { stop() { console.log('app stopped') } }
        }
      },
    }
    export default app
  `)
  const result = await exec(process.execPath, [...cli, 'start'], { ...execOptions, cwd: directory })
  assert.equal(result.stdout, 'app stopped\n')
  assert.equal(result.stderr, '')
})

test('CLI reports a missing --env-file before loading the app config', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-cli-env-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const config = fileURLToPath(new URL('./fixtures/delayed.config.mjs', import.meta.url))
  await assert.rejects(exec(process.execPath, [...cli, 'start', '--config-file', config, '--env-file', 'missing.env'], {
    ...execOptions, cwd: directory,
  }), { code: 1, stdout: '', stderr: /ENOENT.*missing\.env/ })
})

test('CLI reports the failing config path and exits nonzero', { timeout: 5000 }, async () => {
  const name = 'missing config.mjs'
  const child = spawn(process.execPath, [...cli, 'start', '--config-file', name], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', (part) => { errors += part })
  assert.deepEqual(await once(child, 'close'), [1, null])
  assert.match(errors, /Failed to load app config.*missing config\.mjs/)
})

test('SIGTERM stops the CLI during config import', { timeout: 2500 }, async (t) => {
  const child = spawn(process.execPath, [...cli, 'start', '--config-file', 'delayed.config.mjs'], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(child, 'close')
  const output = createInterface({ input: child.stdout })
  t.after(async () => {
    output.close()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  })

  const [loading] = await Promise.race([
    once(output, 'line'),
    closed.then(([code]) => assert.fail(`CLI exited before loading config (${code})`)),
  ])
  assert.equal(loading, 'config loading')
  child.kill('SIGTERM')
  assert.deepEqual(await closed, [0, null])
})

test('a config that never finishes evaluation is reported as a startup failure', { timeout: 5000 }, async () => {
  const child = spawn(process.execPath, [...cli, 'start', '--config-file', 'unsettled.config.mjs'], {
    cwd,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', (part) => { errors += part })
  assert.deepEqual(await once(child, 'close'), [1, null])
  assert.match(errors, /Failed to load app config.*unsettled\.config\.mjs/)
})

test('CLI waits for startup without a deadline and cleans up on SIGTERM', { timeout: 5000 }, async (t) => {
  const child = spawn(process.execPath, [...cli, 'start', '--config-file', 'waiting.config.mjs'], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(child, 'close')
  const output = createInterface({ input: child.stdout })
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', (part) => { errors += part })
  t.after(async () => {
    output.close()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  })

  const exitedEarly = closed.then(([code]) => assert.fail(`CLI exited while waiting for startup (${code}): ${errors}`))
  assert.deepEqual(await Promise.race([once(output, 'line'), exitedEarly]), ['waiting for a service'])
  await Promise.race([delay(100), exitedEarly])

  const disposed = once(output, 'line')
  child.kill('SIGTERM')
  assert.deepEqual(await closed, [0, null], errors)
  assert.deepEqual(await disposed, ['startup resources closed'])
})

test('CLI flushes piped output written during application cleanup', { timeout: 5000 }, async () => {
  const child = spawn(process.execPath, [...cli, 'start', '--config-file', 'output.config.mjs'], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = 0
  let stderr = 0
  child.stdout.on('data', (part) => { stdout += part.length })
  child.stderr.on('data', (part) => { stderr += part.length })
  assert.deepEqual(await once(child, 'close'), [0, null])
  assert.equal(stdout, 2 * 1024 * 1024)
  assert.equal(stderr, 2 * 1024 * 1024)
})
