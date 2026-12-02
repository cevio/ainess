import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { http } from '@ainess/http'
import { rscClient } from '@ainess/rsc-client'
import { buildWeb } from '@ainess/rsc-client/build'
import { defineApp, use } from '../dist/index.js'

test('builds and installs RSC pages alongside HTTP controllers', { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(fileURLToPath(new URL('../.rsc-test-', import.meta.url)))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const outputDir = join(directory, 'release')
  await buildWeb({
    root: fileURLToPath(new URL('./fixtures/rsc/', import.meta.url)),
    controllers: 'controllers',
    layout: 'layout.tsx',
    outputDir,
    moduleId: 'framework-test',
    buildId: 'test',
  })

  const running = await defineApp({
    plugins: {
      http: use(http, { controllers: { directory: new URL('./fixtures/http/', import.meta.url), prefix: '/api' } }),
      rsc: use(rscClient({ directory: outputDir })),
    },
  }).start()
  try {
    assert.throws(() => running.ctx.http.route('GET', '/rsc', () => {}), /already declared/)
    assert.throws(() => running.ctx.http.route('GET', '/api/health', () => {}), /already declared/)
  } finally {
    await running.stop()
  }
})
