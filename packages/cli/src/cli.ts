#!/usr/bin/env -S node --
import { configureStartCommand, createProcessCommand, requireOptionValue, runCommand } from '@ainess/app-start/command'
import { InvalidArgumentError, Option } from 'commander'
import { startConfigCenter, startRegistry } from './servers.js'

const program = createProcessCommand('ainess').description('Run Ainess applications and services')
configureStartCommand(program.command('start'))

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

await runCommand(program)
