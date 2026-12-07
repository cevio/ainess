import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { constants } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { next as hasNext, rsc as hasRsc } from './build-components.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = join(root, 'dist')
const require = createRequire(import.meta.url)

class BuildInterrupted extends Error {
  constructor(signal) {
    super(`Build interrupted by ${signal}`)
    this.signal = signal
  }
}

function signalExitCode(signal) {
  return 128 + constants.signals[signal]
}

async function command(packageName, name) {
  const manifest = require.resolve(packageName + '/package.json')
  const { bin } = JSON.parse(await readFile(manifest, 'utf8'))
  return join(dirname(manifest), typeof bin === 'string' ? bin : bin[name])
}

async function runProcess(file, args, env, signal, compiler = false) {
  signal?.throwIfAborted()
  const group = compiler && Boolean(signal) && process.platform !== 'win32'
  const child = spawn(process.execPath, [file, ...args], { cwd: root, env, stdio: 'inherit', detached: group })
  let failure
  child.on('error', error => { failure ??= error })
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })))

  const stop = name => {
    try {
      if (group && child.pid) process.kill(-child.pid, name)
      else child.kill(name)
    } catch (error) {
      if (error.code !== 'ESRCH') failure ??= error
    }
  }
  let forceStop
  const abort = signal && addAbortListener(signal, () => {
    const reason = signal.reason
    stop(reason instanceof BuildInterrupted ? reason.signal : 'SIGTERM')
    if (compiler) forceStop = setTimeout(() => stop('SIGKILL'), 5_000).unref()
  })
  try {
    const result = await closed
    // A compiler may exit before its workers. Stop any remaining members before cleaning the release.
    if (group && signal.aborted) stop('SIGKILL')
    if (failure) throw failure
    return result
  } finally {
    clearTimeout(forceStop)
    abort?.[Symbol.dispose]()
  }
}

async function runCompiler(file, args, env, signal) {
  const { code, signal: stoppedBy } = await runProcess(file, args, env, signal, true)
  signal?.throwIfAborted()
  if (code !== 0) {
    const detail = stoppedBy ? `received ${stoppedBy}` : `exited with code ${code}`
    throw Object.assign(new Error(`Compiler ${basename(file)} ${detail}`), { status: code, signal: stoppedBy })
  }
}

async function compileServer(release, env, signal) {
  const output = join(release, 'server')
  await runCompiler(await command('typescript', 'tsc'), ['-p', 'tsconfig.json', '--outDir', output], env, signal)
  await access(join(output, 'ainess.config.js'))
  await Promise.all(['controllers', 'models', 'services']
    .map(directory => mkdir(join(output, directory), { recursive: true })))
}

async function compileNext(project, env, signal) {
  const next = await command('next', 'next')
  await runCompiler(next, ['build', project], env, signal)
  await access(join(project, '.next', 'BUILD_ID'))
  await access(join(project, 'next-env.d.ts'))
}

async function compileRsc(release, env, signal) {
  await runCompiler(await command('typescript', 'tsc'), ['-p', 'tsconfig.rsc.json'], env, signal)
  await runCompiler(join(root, 'scripts', 'build-rsc.mjs'), [release], env, signal)
  const { WEB_MANIFEST } = await import('@ainess/rsc-client/manifest')
  await access(join(release, 'rsc', WEB_MANIFEST))
}

async function buildProject({ development = false, rsc = false, next = false, part, signal } = {}) {
  const buildNext = part ? part === 'next' : hasNext || next
  const buildRsc = part ? part === 'rsc' : hasRsc || rsc
  const mode = development ? 'development' : 'production'
  const env = { ...process.env, NODE_ENV: mode }
  const parent = join(dist, part ? 'artifacts' : 'releases')
  signal?.throwIfAborted()
  await mkdir(parent, { recursive: true })
  const release = await mkdtemp(join(parent, 'build-'))
  try {
    signal?.throwIfAborted()
    if (!part || part === 'server') await compileServer(release, env, signal)
    if (buildNext) {
      signal?.throwIfAborted()
      const { prepareNextProject } = await import('./prepare-next.mjs')
      const nextDev = development && part !== 'next'
      const project = await prepareNextProject(root, release, nextDev)
      if (!nextDev) await compileNext(project, env, signal)
    }
    if (buildRsc) await compileRsc(release, env, signal)
    signal?.throwIfAborted()
    if (part) {
      process.stdout.write('Built ' + part + ' in ' + release + '\n')
    } else if (!development) {
      const entry = join(release, '.entry.tmp')
      const directory = './releases/' + basename(release)
      const types = buildNext ? '/// <reference path="' + directory + '/next/next-env.d.ts" />\n' : ''
      const configuration = "export { default } from '" + directory + "/server/ainess.config.js'\n"
      await writeFile(entry, types + configuration, { flag: 'wx' })
      signal?.throwIfAborted()
      await rename(entry, join(dist, 'ainess.config.js'))
    }
    return { entry: join(release, 'server', 'ainess.config.js'), buildNext }
  } catch (cause) {
    try {
      await rm(release, { recursive: true, force: true })
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], 'Build and cleanup failed', { cause })
    }
    throw cause
  }
}

export async function build(options) {
  const { entry } = await buildProject(options)
  return entry
}

async function startDevelopment(entry, args, next, signal) {
  const release = dirname(dirname(entry))
  try {
    const ainess = fileURLToPath(import.meta.resolve('@ainess/app-start/bin'))
    const env = { ...process.env, NODE_ENV: 'development' }
    if (next) env.AINESS_NEXT_DIST_DIR = relative(root, join(release, 'next', '.next')).split(sep).join('/')
    const { code, signal: stoppedBy } = await runProcess(ainess, ['--config-file', entry, ...args], env, signal)
    process.exitCode = code ?? signalExitCode(stoppedBy)
  } finally {
    // The development session owns this directory through shutdown of the application process.
    await rm(release, { recursive: true, force: true })
  }
}

export async function runBuild(options, args = []) {
  const cancellation = new AbortController()
  const stop = signal => cancellation.abort(new BuildInterrupted(signal))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    const { entry, buildNext } = await buildProject({ ...options, signal: cancellation.signal })
    if (options.development && !options.part) await startDevelopment(entry, args, buildNext, cancellation.signal)
  } catch (error) {
    if (!(error instanceof BuildInterrupted)) throw error
    process.exitCode = signalExitCode(error.signal)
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
  await runBuild({ development: dev, rsc, next }, positionals)
}
