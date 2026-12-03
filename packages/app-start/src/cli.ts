#!/usr/bin/env -S node --
import { configureStartCommand, createProcessCommand, runCommand } from './command.js'

const program = createProcessCommand('ainess-start')
configureStartCommand(program)
await runCommand(program)
