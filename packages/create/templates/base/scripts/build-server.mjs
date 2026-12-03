import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = join(root, 'dist')
const server = join(dist, 'server')
const compilerPackage = createRequire(import.meta.url).resolve('typescript/package.json')
const compiler = JSON.parse(await readFile(compilerPackage, 'utf8'))
const tsc = join(dirname(compilerPackage), compiler.bin.tsc)

await mkdir(server, { recursive: true })
const release = await mkdtemp(join(server, 'build-'))
try {
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--outDir', release], { cwd: root, stdio: 'inherit' })
  await access(join(release, 'ainess.config.js'))
  await Promise.all(['controllers', 'models'].map(directory => mkdir(join(release, directory), { recursive: true })))
  const entry = join(release, '.entry.tmp')
  await writeFile(entry, `export { default } from './server/${basename(release)}/ainess.config.js'\n`)
  await rename(entry, join(dist, 'ainess.config.js'))
} catch (cause) {
  try {
    await rm(release, { recursive: true, force: true })
  } catch (cleanup) {
    throw new AggregateError([cause, cleanup], 'Server build and cleanup failed', { cause })
  }
  throw cause
}
