import { execFileSync, spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = join(root, 'dist')
const require = createRequire(import.meta.url)

async function command(packageName, name) {
  const manifest = require.resolve(packageName + '/package.json')
  const { bin } = JSON.parse(await readFile(manifest, 'utf8'))
  return join(dirname(manifest), typeof bin === 'string' ? bin : bin[name])
}

function run(file, args, env) {
  execFileSync(process.execPath, [file, ...args], { cwd: root, env, stdio: 'inherit' })
}

async function compileServer(release, env) {
  const output = join(release, 'server')
  run(await command('typescript', 'tsc'), ['-p', 'tsconfig.json', '--outDir', output], env)
  await access(join(output, 'ainess.config.js'))
  await Promise.all(['controllers', 'models'].map(directory => mkdir(join(output, directory), { recursive: true })))
}

async function compileNext(project, env) {
  const next = await command('next', 'next')
  run(next, ['build', project], env)
  await access(join(project, '.next', 'BUILD_ID'))
  await access(join(project, 'next-env.d.ts'))
}

async function compileRsc(release, env) {
  run(await command('typescript', 'tsc'), ['-p', 'tsconfig.rsc.json'], env)
  run(join(root, 'scripts', 'build-rsc.mjs'), [release], env)
}

export async function build({ development = false, rsc = false, next = false, part } = {}) {
  const mode = development ? 'development' : 'production'
  const env = { ...process.env, NODE_ENV: mode }
  const parent = join(dist, part ? 'artifacts' : 'releases')
  await mkdir(parent, { recursive: true })
  const release = await mkdtemp(join(parent, 'build-'))
  try {
    if (!part || part === 'server') await compileServer(release, env)
    if (part === 'next' || next) {
      const { prepareNextProject } = await import('./prepare-next.mjs')
      const nextDev = development && part !== 'next'
      const project = await prepareNextProject(root, release, nextDev)
      if (!nextDev) await compileNext(project, env)
    }
    if (part === 'rsc' || rsc) await compileRsc(release, env)
    if (part) {
      process.stdout.write('Built ' + part + ' in ' + release + '\n')
    } else if (!development) {
      const entry = join(release, '.entry.tmp')
      const directory = './releases/' + basename(release)
      const types = next ? '/// <reference path="' + directory + '/next/next-env.d.ts" />\n' : ''
      const configuration = "export { default } from '" + directory + "/server/ainess.config.js'\n"
      await writeFile(entry, types + configuration, { flag: 'wx' })
      await rename(entry, join(dist, 'ainess.config.js'))
    }
    return join(release, 'server', 'ainess.config.js')
  } catch (cause) {
    try {
      await rm(release, { recursive: true, force: true })
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], 'Build and cleanup failed', { cause })
    }
    throw cause
  }
}

async function startDevelopment(entry, args, next) {
  const ainess = fileURLToPath(import.meta.resolve('@ainess/app-start/bin'))
  const env = { ...process.env, NODE_ENV: 'development' }
  if (next) {
    const release = dirname(dirname(entry))
    env.AINESS_NEXT_DIST_DIR = relative(root, join(release, 'next', '.next')).split(sep).join('/')
  }
  const child = spawn(process.execPath, [ainess, '--config-file', entry, ...args], {
    cwd: root, env, stdio: 'inherit',
  })
  const stop = signal => child.kill(signal)
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    process.exitCode = await new Promise((done, fail) => {
      child.once('error', fail)
      child.once('close', (code, signal) => done(code ?? (signal === 'SIGINT' ? 130 : 143)))
    })
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values: { dev, rsc, next }, positionals } = parseArgs({
    allowPositionals: true,
    options: { dev: { type: 'boolean' }, rsc: { type: 'boolean' }, next: { type: 'boolean' } },
  })
  if (!dev && positionals.length) throw new TypeError('Unexpected build arguments')
  const entry = await build({ development: dev, rsc, next })
  if (dev) await startDevelopment(entry, positionals, next)
}
