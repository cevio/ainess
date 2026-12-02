#!/usr/bin/env node
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { verifyRscArtifact } from '@ainess/rsc/artifact'
import type { BuildRscModuleOptions } from './build.js'

const usage = 'Usage:\n  ainess-rsc build <config-file>\n  ainess-rsc verify <artifact-directory>\n'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function loadBuildOptions(path: string): Promise<BuildRscModuleOptions> {
  try {
    const { default: config } = await import(pathToFileURL(path).href) as { default?: BuildRscModuleOptions }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new TypeError('Expected a default export with RSC build options')
    }
    return config
  } catch (cause) {
    throw new Error(`Failed to load RSC build config ${path}: ${errorMessage(cause)}`, { cause })
  }
}

async function prepareBuild(path: string) {
  const config = await loadBuildOptions(path)
  const { buildRscModule } = await import('./build.js')
  return (signal: AbortSignal) => buildRscModule({
    ...config,
    root: resolve(dirname(path), config.root ?? '.'),
    signal: config.signal ? AbortSignal.any([signal, config.signal]) : signal,
  })
}

async function run(args: string[]): Promise<void> {
  const [command, location] = args
  if (args.length === 1 && (command === '--help' || command === '-h')) {
    process.stdout.write(usage)
    return
  }
  if (args.length !== 2 || !location || (command !== 'build' && command !== 'verify')) {
    process.stderr.write(usage)
    process.exitCode = 1
    return
  }

  const cancellation = new AbortController()
  let interruptedExitCode: number | undefined
  const interrupt = () => stop('SIGINT', 130)
  const terminate = () => stop('SIGTERM', 143)
  function stop(signal: string, exitCode: number) {
    if (cancellation.signal.aborted) return
    interruptedExitCode = exitCode
    cancellation.abort(new Error(`RSC ${command} interrupted by ${signal}`))
  }

  try {
    const path = resolve(location)
    const execute = command === 'build'
      ? await prepareBuild(path)
      : (signal: AbortSignal) => verifyRscArtifact(path, { signal })
    // Node can terminate module evaluation before the program owns any build staging directory.
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', terminate)
    const manifest = await execute(cancellation.signal)
    process.stdout.write(JSON.stringify(manifest, null, 2) + '\n')
  } catch (error) {
    process.stderr.write(errorMessage(error) + '\n')
    process.exitCode = interruptedExitCode ?? 1
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}

await run(process.argv.slice(2))
