import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildRscModule } from '@ainess/rsc-build'
import { verifyRscArtifact } from '@ainess/rsc/artifact'

const root = fileURLToPath(new URL('./fixtures/module/', import.meta.url))

test('builds named entries with independent SSR and browser references for use client exports', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const outputDir = join(directory, 'result')
  const manifest = await buildRscModule({
    root,
    outputDir,
    moduleId: 'catalog',
    buildId: 'first',
    entries: {
      listing: { source: './page.jsx' },
      total: { source: './summary.jsx', exportName: 'Summary' },
    },
  })

  assert.deepEqual(await verifyRscArtifact(outputDir), manifest)
  assert.deepEqual(manifest.entries, ['listing', 'total'])
  assert.ok(manifest.targets.ssr)
  assert.ok(manifest.targets.browser)
  const code = await readFile(join(outputDir, manifest.targets.server), 'utf8')
  assert.match(code, /registerClientReference/)
  assert.doesNotMatch(code, /client button label/)
  assert.ok(manifest.files.some((file) => file.public && file.path.endsWith('.css')))
})

test('builds a pure server module without generating client targets', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const outputDir = join(directory, 'result')
  const manifest = await buildRscModule({
    root,
    outputDir,
    moduleId: 'totals',
    buildId: 'first',
    entries: { total: { source: './summary.jsx', exportName: 'Summary' } },
  })
  assert.deepEqual(await verifyRscArtifact(outputDir), manifest)
  assert.deepEqual(manifest.targets, { server: 'server.mjs' })
  assert.deepEqual(manifest.styles, [])
})

test('requires a server-owned entry before supplying a private render context', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await assert.rejects(buildRscModule({
    root,
    outputDir: join(directory, 'result'),
    moduleId: 'catalog',
    buildId: 'first',
    entries: { listing: { source: './client.jsx', exportName: 'Counter' } },
  }), /entry.*server component/i)
})
