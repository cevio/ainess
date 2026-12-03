import { mkdir, open, readdir, readFile, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderAppConfig } from './app-config.js'
import { renderProjectFiles, selectTemplates, type TemplateName } from './templates.js'

export type { TemplateName } from './templates.js'

export interface CreateProjectOptions {
  readonly directory: string
  readonly templates?: readonly string[]
  readonly registry?: string
}

export interface CreatedProject {
  readonly directory: string
  readonly name: string
  readonly templates: readonly TemplateName[]
}

const templatesDirectory = fileURLToPath(new URL('../templates/', import.meta.url))

async function collectTemplate(
  files: Map<string, string | Buffer>, template: string, directory: string, prefix = '',
): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    const source = join(directory, entry.name)
    const destination = join(prefix, entry.name === 'gitignore' ? '.gitignore' : entry.name)
    if (entry.isDirectory()) {
      await collectTemplate(files, template, source, destination)
      continue
    }
    if (!entry.isFile()) throw new Error(`Unexpected file in template ${template}: ${destination}`)
    if (files.has(destination)) throw new Error(`Template ${template} duplicates ${destination}`)
    files.set(destination, await readFile(source))
  }
}

async function makeDirectories(directory: string, created: string[]): Promise<void> {
  const first = await mkdir(directory, { recursive: true })
  if (first === undefined) return
  let path = first
  created.push(path)
  for (const segment of relative(first, directory).split(sep).filter(Boolean)) {
    path = join(path, segment)
    created.push(path)
  }
}

async function assertEmptyDirectory(directory: string): Promise<void> {
  try {
    if ((await readdir(directory)).length > 0) throw new Error(`Destination is not empty: ${directory}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function writeProject(directory: string, files: ReadonlyMap<string, string | Buffer>): Promise<void> {
  const directories: string[] = []
  const written: string[] = []
  try {
    await makeDirectories(directory, directories)
    await assertEmptyDirectory(directory)
    // Reserve package.json before writing any other file so concurrent creators cannot interleave.
    for (const [path, content] of files) {
      const destination = join(directory, path)
      await makeDirectories(dirname(destination), directories)
      const file = await open(destination, 'wx')
      written.push(destination)
      try {
        await file.writeFile(content)
      } finally {
        await file.close()
      }
    }
  } catch (cause) {
    const cleanup = await Promise.allSettled(written.map(path => unlink(path)))
    const failures = cleanup.filter(result => result.status === 'rejected').map(result => result.reason as unknown)
    for (const path of directories.reverse()) {
      try {
        await rmdir(path)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') failures.push(error)
      }
    }
    if (failures.length) {
      throw new AggregateError([cause, ...failures], 'Project creation and cleanup failed', { cause })
    }
    throw cause
  }
}

export async function createProject(options: CreateProjectOptions): Promise<CreatedProject> {
  const { directory, templates = ['http'], registry } = options
  const selected = selectTemplates(templates)
  if (!directory.trim()) throw new TypeError('Specify a project directory')
  const destination = resolve(directory)
  const name = basename(destination)
  if (!/^[a-z0-9][a-z0-9._-]{0,213}$/.test(name) || name === 'node_modules' || name === 'favicon.ico') {
    throw new TypeError('Use a valid lowercase npm package name for the destination directory')
  }
  await assertEmptyDirectory(destination)

  const files = new Map<string, Buffer | string>(Object.entries({
    ...await renderProjectFiles(name, selected, registry),
    [join('src', 'ainess.config.ts')]: renderAppConfig(name, selected),
  }))
  for (const template of ['base', ...selected]) {
    await collectTemplate(files, template, join(templatesDirectory, template))
  }
  await writeProject(destination, files)
  return { directory: destination, name, templates: [...selected] }
}
