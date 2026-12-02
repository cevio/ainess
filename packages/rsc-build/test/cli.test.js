import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url))
const dependencies = fileURLToPath(new URL('../node_modules/', import.meta.url))
const execute = promisify(execFile)

/**
 * @param {string[]} args
 * @param {string} [cwd]
 */
function run(args, cwd) {
  return execute(process.execPath, [bin, ...args], { cwd, timeout: 15_000 })
}

test('build resolves the ESM config and its relative root, and verify prints the same manifest', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-cli-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const project = join(directory, 'project with spaces')
  const root = join(project, 'source')
  await mkdir(root, { recursive: true })
  await symlink(dependencies, join(root, 'node_modules'), 'junction')
  await writeFile(join(root, 'entry.jsx'), 'export default function Greeting() { return <p>Hello</p> }')
  const config = join(project, 'rsc config.mjs')
  await writeFile(config, `export default {
    root: './source',
    outputDir: './build',
    moduleId: 'greetings', buildId: 'one',
    entries: { greeting: { source: './entry.jsx' } }
  }`)

  const artifact = join(root, 'build')
  const built = await run(['build', relative(directory, config)], directory)
  const manifest = JSON.parse(built.stdout)
  assert.equal(manifest.moduleId, 'greetings')
  assert.deepEqual(manifest.entries, ['greeting'])
  assert.equal(built.stderr, '')

  const verified = await run(['verify', relative(directory, artifact)], directory)
  assert.deepEqual(JSON.parse(verified.stdout), manifest)
  assert.equal(verified.stderr, '')
  await writeFile(join(artifact, manifest.targets.server), 'changed')
  await assert.rejects(run(['verify', artifact], directory), { code: 1, stderr: /size mismatch/ })
})

test('help and invalid commands explain how to use the CLI', async () => {
  const help = await run(['--help'])
  assert.match(help.stdout, /ainess-rsc build <config-file>/)
  assert.match(help.stdout, /ainess-rsc verify <artifact-directory>/)
  await assert.rejects(run(['build']), { code: 1, stderr: /Usage/ })
  await assert.rejects(run(['unknown', 'example']), { code: 1, stderr: /Usage/ })
})

test('SSR and browser client code share the build environment and its dependency branches', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-environment-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await symlink(dependencies, join(directory, 'node_modules'), 'junction')
  await writeFile(join(directory, 'page.jsx'), "import Card from './client.jsx'; export default () => <Card/>")
  await writeFile(join(directory, 'client.jsx'), `'use client'
    import flavor from './flavor.cjs'
    export default function Card() { return process.env.NODE_ENV + '/' + flavor }`)
  await writeFile(join(directory, 'flavor.cjs'), `module.exports = process.env.NODE_ENV === 'production'
    ? require('./optimized.cjs') : require('./debug.cjs')`)
  await writeFile(join(directory, 'optimized.cjs'), "module.exports = 'optimized'")
  await writeFile(join(directory, 'debug.cjs'), "module.exports = 'debug'")
  const config = join(directory, 'config.mjs')
  await writeFile(config, `export default {
    outputDir: './' + (process.env.NODE_ENV ?? 'development'), moduleId: 'cards', buildId: 'first',
    entries: { card: { source: './page.jsx' } }
  }`)
  for (const nodeEnv of /** @type {const} */ (['production', 'test', undefined])) {
    const mode = nodeEnv ?? 'development'
    const outputDir = join(directory, mode)
    const env = { ...process.env }
    if (nodeEnv === undefined) Reflect.deleteProperty(env, 'NODE_ENV')
    else env.NODE_ENV = nodeEnv
    const { stdout } = await execute(process.execPath, [bin, 'build', config], { env })
    const { targets } = JSON.parse(stdout)
    for (const target of [targets.ssr, targets.browser]) {
      const { clientModules } = await import(pathToFileURL(join(outputDir, target)).href)
      const [load] = Object.values(clientModules)
      assert.equal((await load()).default(), mode + (mode === 'production' ? '/optimized' : '/debug'), target)
    }
  }
})

test('build reports the config path when an ESM default export is missing', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-cli-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const config = join(directory, 'empty-config.mjs')
  await writeFile(config, 'export const missingDefault = true')
  await assert.rejects(run(['build', config]), { code: 1, stderr: /empty-config\.mjs[\s\S]*default export/ })
})

test('SIGTERM can stop an ESM config before build staging begins', {
  skip: process.platform === 'win32',
  timeout: 5_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-cli-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const config = join(directory, 'pending-config.mjs')
  await writeFile(config, `
    process.stderr.write('loading config\\n')
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    export default {}
  `)
  const child = spawn(process.execPath, [bin, 'build', config], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  const exited = once(child, 'exit')
  await once(child.stderr, 'data')
  child.kill('SIGTERM')
  assert.deepEqual(await exited, [null, 'SIGTERM'])
})
