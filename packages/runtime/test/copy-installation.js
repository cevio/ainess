import { cp, copyFile, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** @param {import('node:test').TestContext} t @param {URL} source */
export async function copyInstallation(t, source) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-installation-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await Promise.all([
    cp(new URL('dist/', source), join(directory, 'dist'), { recursive: true }),
    copyFile(new URL('package.json', source), join(directory, 'package.json')),
    symlink(fileURLToPath(new URL('node_modules/', source)), join(directory, 'node_modules'), 'junction'),
  ])
  return pathToFileURL(join(directory, 'dist') + sep)
}
