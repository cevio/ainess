import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWeb } from '@ainess/rsc-client/build'

const root = fileURLToPath(new URL('../', import.meta.url))
const mode = process.env.NODE_ENV === 'production' ? 'production' : 'development'
const releases = join(root, 'dist', 'rsc', mode)
const buildId = randomUUID()
await mkdir(releases, { recursive: true })
await buildWeb({
  root,
  outputDir: join(releases, buildId),
  controllers: 'src/controllers',
  layout: 'src/view/layout.tsx',
  publicDir: 'src/view/public',
  moduleId: 'site',
  buildId,
})

const pointer = join(releases, buildId + '.current')
try {
  await writeFile(pointer, buildId + '\n', { flag: 'wx' })
  await rename(pointer, join(releases, 'current'))
} catch (error) {
  await rm(pointer, { force: true })
  throw error
}
