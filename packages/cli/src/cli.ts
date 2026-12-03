#!/usr/bin/env -S node --
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import type { AppDefinition, RunningApp } from '@ainess/framework'
import { Command, InvalidArgumentError, Option } from 'commander'
import { startConfigCenter, startRegistry } from './servers.js'

async function loadApp(location: string): Promise<AppDefinition> {
  try {
    const { default: app }: { default?: AppDefinition } = await import(pathToFileURL(location).href)
    if (typeof app?.start !== 'function') throw new TypeError('Expected a default export from defineApp()')
    return app
  } catch (cause) {
    throw new Error(`Failed to load app config ${location}`, { cause })
  }
}

async function start({ configFile, envFile }: { configFile: string, envFile?: string }): Promise<void> {
  if (envFile !== undefined) process.loadEnvFile(resolve(envFile))
  const location = resolve(configFile)
  const startup = new AbortController()
  const shutdown = new Promise<void>((resolve) => {
    startup.signal.addEventListener('abort', () => resolve(), { once: true })
  })
  const interrupted = new Error('Application startup interrupted')
  const requestStop = () => startup.abort(interrupted)
  let loading = true
  const onIdle = () => startup.abort(loading
    ? new Error(`Failed to load app config ${location}: module evaluation did not complete`)
    : interrupted)
  process.on('SIGINT', requestStop)
  process.on('SIGTERM', requestStop)
  process.once('beforeExit', onIdle)
  try {
    const app = await Promise.race([
      loadApp(location),
      shutdown.then(() => { throw startup.signal.reason }),
    ])
    loading = false
    startup.signal.throwIfAborted()
    // Pending injections may leave the event loop idle before any entry starts.
    const keepAlive = setInterval(() => {}, 2_147_483_647)
    let running: RunningApp
    try {
      running = await app.start({ signal: startup.signal })
    } finally {
      clearInterval(keepAlive)
    }
    await shutdown
    await running.stop()
  } catch (error) {
    if (error !== interrupted) throw error
  } finally {
    process.off('SIGINT', requestStop)
    process.off('SIGTERM', requestStop)
    process.off('beforeExit', onIdle)
  }
}

const commandExited = Symbol('command exited')
const program = new Command('ainess')
  .description('Run Ainess applications and services')
  .exitOverride(({ exitCode }) => {
    process.exitCode = exitCode
    throw commandExited
  })

function requireOptionValue(command: Command, option: Option): Command {
  // Leave a following flag untouched so a missing value can be reported here.
  option.required = false
  option.optional = true
  return command.addOption(option).on('option:' + option.name(), (value: string | null) => {
    if (!value) command.error('error: option \'' + option.flags + '\' argument missing')
  })
}

const startCommand = program.command('start')
  .description('Start an Ainess application')
requireOptionValue(startCommand, new Option('--config-file <file>', 'Path to the ESM application config')
  .default('ainess.config.mjs'))
requireOptionValue(startCommand, new Option('--env-file <file>', 'Load environment variables before importing the app config'))
  .action(start)

function parsePort(value: string): number {
  const port = Number(value)
  if (!value || /\D/.test(value) || port > 65_535) {
    throw new InvalidArgumentError('Expected an integer between 0 and 65535.')
  }
  return port
}

function parseHost(value: string): string {
  const host = value.trim()
  if (!host || host.startsWith('-')) throw new InvalidArgumentError('Expected a non-empty IP address or hostname.')
  return host
}

program.command('registry')
  .description('Start a TCP service registry')
  .requiredOption('--port <port>', 'TCP port (0 assigns an available port)', parsePort)
  .option('--host <host>', 'TCP listen address', parseHost, '127.0.0.1')
  .action(startRegistry)

const configCenterCommand = program.command('config-center')
  .description('Start a TCP configuration center')
  .requiredOption('--registry-port <port>', 'Registry TCP port', (value) => {
    const port = parsePort(value)
    if (port === 0) throw new InvalidArgumentError('Registry port must be between 1 and 65535.')
    return port
  })
  .option('--registry-host <host>', 'Registry address', parseHost, '127.0.0.1')
  .option('--port <port>', 'TCP listen port (defaults to an available port)', parsePort)
  .option('--host <host>', 'TCP listen address (defaults to MICRO_HOST or a local IPv4 address)', parseHost)
requireOptionValue(configCenterCommand, new Option('--directory <path>', 'YAML config directory (defaults to ~/.registry/configs)'))
  .action(startConfigCenter)

try {
  await program.parseAsync()
} catch (error) {
  if (error !== commandExited) {
    process.exitCode = 1
    process.stderr.write(`${inspect(error)}\n`)
  }
}

// Long-lived runtime handles can outlive the app. Flush both streams before exiting.
await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => {
  stream.write('', () => resolve())
})))
process.exit()
