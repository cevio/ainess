import { inspect } from 'node:util'
import { Command, Option } from 'commander'
import { startApplication } from './start.js'

export { watchShutdown } from './shutdown.js'

const commandExited = Symbol('command exited')

export function createProcessCommand(name: string): Command {
  return new Command(name).exitOverride(({ exitCode }) => {
    process.exitCode = exitCode
    throw commandExited
  })
}

export function requireOptionValue(command: Command, option: Option): Command {
  // Leave a following flag untouched so a missing value can be reported here.
  option.required = false
  option.optional = true
  return command.addOption(option).on('option:' + option.name(), (value: string | null) => {
    if (!value) command.error('error: option \'' + option.flags + '\' argument missing')
  })
}

export function configureStartCommand(command: Command): void {
  command.description('Start an Ainess application')
  requireOptionValue(command, new Option('--config-file <file>', 'Path to the ESM application config')
    .default('ainess.config.mjs'))
  requireOptionValue(command, new Option('--env-file <file>',
    'Load environment variables before importing the app config'))
  command.action(startApplication)
}

export async function runCommand(program: Command): Promise<never> {
  try {
    await program.parseAsync()
  } catch (error) {
    if (error !== commandExited) {
      process.exitCode = 1
      process.stderr.write(`${inspect(error)}\n`)
    }
  }

  // Long-lived runtime handles can outlive the app. Flush both streams before exiting.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => {
    stream.write('', () => resolve())
  })))
  process.exit()
}
