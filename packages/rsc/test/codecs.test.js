import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const execute = promisify(execFile)

test('the internal Flight build function writes both codecs to its supplied output directory', async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'ainess-flight-codecs-'))
  t.after(() => rm(outDir, { recursive: true, force: true }))
  const module = new URL('../src/flight/build-codecs.ts', import.meta.url).href
  await execute(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { buildFlightCodecs } from ${JSON.stringify(module)}
    await buildFlightCodecs(${JSON.stringify(outDir)})
  `])
  for (const target of ['node', 'browser']) {
    const code = await readFile(join(outDir, `generated-${target}.js`), 'utf8')
    assert.match(code, /export function createDecoder/)
  }
})
