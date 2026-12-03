#!/usr/bin/env node
import { Command, CommanderError } from 'commander'
import { createProject } from './create-project.js'
import { templateNames } from './templates.js'

const program = new Command('create-ainess')
  .description('Create an Ainess application from one or more templates')
  .argument('<directory>', 'Destination directory')
  .option('--template <names>', `Comma-separated templates: ${templateNames.join(', ')} (default: http)`,
    (value, previous: string[] = []) => [...previous, ...value.split(',').map(name => name.trim())])
  .exitOverride()
  .action(async (directory: string, { template }: { template?: string[] }) => {
    const project = await createProject({ directory, templates: template })
    process.stdout.write(`Created ${project.name} (${project.templates.join(', ')}) in ${project.directory}\n` +
      '\nRun these commands in the project directory:\n\n  pnpm install\n  pnpm build\n  pnpm start\n')
  })

try {
  await program.parseAsync()
} catch (error) {
  if (error instanceof CommanderError) {
    process.exitCode = error.exitCode
  } else {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
