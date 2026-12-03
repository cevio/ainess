import { defineApp } from '@ainess/framework'

const duringImport = process.env.AINESS_CLI_TEST_VALUE ?? null

export default defineApp(() => {
  console.log(JSON.stringify({
    duringImport,
    duringStartup: process.env.AINESS_CLI_TEST_VALUE ?? null,
    priority: process.env.AINESS_CLI_TEST_PRIORITY,
  }))
  return {}
})
