import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

test('the website runtime installs without the site compiler', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  for (const compiler of ['@ainess/rsc-site-build', '@ainess/rsc-build', 'esbuild', 'oxc-parser']) {
    assert.equal(Object.hasOwn(pkg.dependencies, compiler), false, compiler)
  }
})

test('the old build entry rejects with the new package and import in its migration message', async () => {
  const { buildWeb } = await import('@ainess/rsc-client/build')
  await assert.rejects(buildWeb(), /pnpm add -D @ainess\/rsc-site-build.*import \{ buildWeb \} from '@ainess\/rsc-site-build'/s)
})
