import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)
const scripts = new URL('../templates/base/scripts/', import.meta.url)

const compilerGate = `import { access, writeFile } from 'node:fs/promises'
import { dirname, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

if (process.argv[1]?.endsWith(['typescript', 'bin', 'tsc'].join(sep))) {
  const output = process.argv[process.argv.indexOf('--outDir') + 1]
  const stop = async () => {
    await delay(50)
    await access(dirname(output))
    await writeFile(process.env.TEST_COMPILER_STOPPED, 'stopped')
    process.exit(0)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  setInterval(() => {}, 60_000)
  await writeFile(process.env.TEST_COMPILER_STARTED, String(process.pid))
  await new Promise(() => {})
}
`

/** @param {string} directory @param {string} file */
async function waitForCompiler(directory, file) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const pid = await readFile(join(directory, file), 'utf8').catch(() => '')
    if (pid.length) return Number(pid)
    await delay(25)
  }
  assert.fail('Timed out waiting for the TypeScript subprocess')
}

for (const { signal, code, args, output } of /** @type {const} */ ([
  { signal: 'SIGINT', code: 130, args: ['scripts/build.mjs', '--dev'], output: 'releases' },
  { signal: 'SIGTERM', code: 143, args: ['scripts/build-server.mjs'], output: 'artifacts' },
])) {
  test(`cancels a generated ${output} build after ${signal} and waits for its compiler`, {
    skip: process.platform === 'win32', timeout: 30_000,
  }, async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'ainess-build-interrupt-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))
    await Promise.all(['src', 'scripts', 'node_modules'].map(path => mkdir(join(cwd, path))))
    await symlink(dirname(require.resolve('typescript/package.json')), join(cwd, 'node_modules/typescript'), 'junction')
    await Promise.all(['build.mjs', 'build-server.mjs'].map(script =>
      copyFile(new URL(script, scripts), join(cwd, 'scripts', script))))
    await writeFile(join(cwd, 'package.json'), '{"type":"module"}\n')
    await writeFile(join(cwd, 'src/ainess.config.ts'), 'export default {}\n')
    await writeFile(join(cwd, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { rootDir: 'src', target: 'ES2023', module: 'NodeNext', outDir: 'dist/local' },
      include: ['src/ainess.config.ts'],
    }))
    await exec(process.execPath, ['scripts/build.mjs'], { cwd })
    const entry = join(cwd, 'dist/ainess.config.js')
    const previousEntry = await readFile(entry, 'utf8')
    const builds = join(cwd, 'dist', output)
    await mkdir(builds, { recursive: true })
    const previousBuilds = await readdir(builds)
    const preload = join(cwd, 'compiler-gate.mjs')
    const started = 'compiler-started'
    const stopped = join(cwd, 'compiler-stopped')
    await writeFile(preload, compilerGate)

    const builder = spawn(process.execPath, args, {
      cwd, detached: true, stdio: 'ignore', env: {
        ...process.env,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=' + pathToFileURL(preload).href].filter(Boolean).join(' '),
        TEST_COMPILER_STARTED: join(cwd, started), TEST_COMPILER_STOPPED: stopped,
      },
    })
    const exited = once(builder, 'exit')
    let compilerPid = 0
    try {
      compilerPid = await waitForCompiler(cwd, started)
      assert.ok(builder.pid)
      process.kill(signal === 'SIGINT' ? -builder.pid : builder.pid, signal)
      assert.deepEqual(await exited, [code, null])
      assert.equal(await readFile(stopped, 'utf8'), 'stopped')
      assert.equal(await readFile(entry, 'utf8'), previousEntry)
      assert.deepEqual(await readdir(builds), previousBuilds)
    } finally {
      if (compilerPid !== 0 && !await readFile(stopped, 'utf8').catch(() => '')) {
        try { process.kill(compilerPid, 'SIGKILL') } catch (error) {
          if ((/** @type {NodeJS.ErrnoException} */ (error)).code !== 'ESRCH') throw error
        }
      }
      if (builder.pid && builder.exitCode === null && builder.signalCode === null) {
        process.kill(-builder.pid, 'SIGKILL')
        await exited
      }
    }
  })
}
