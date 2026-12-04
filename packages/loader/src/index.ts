import { readdir } from 'node:fs'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { waitForSignal } from '@ainess/runtime/abort'
import { glob } from 'glob'

export { parseFileRoute, type FileRouteOptions, type FileRouteSegment } from './file-route.js'

export interface ModuleFile {
  readonly absolutePath: string
  readonly relativePath: string
  readonly stem: string
}

const scannedImportPaths = new WeakMap<ModuleFile, string>()

export interface LoadModulesOptions {
  directory: string | URL
  suffix: string
  extensions?: readonly string[]
}

function moduleSource(
  { directory, suffix, extensions = ['.js', '.mjs'] }: LoadModulesOptions,
) {
  if (!suffix || suffix.includes('/') || suffix.includes('\\')) {
    throw new TypeError('The module suffix must be a non-empty part of a file name')
  }
  if (!Array.isArray(extensions) || extensions.some(extension => typeof extension !== 'string')) {
    throw new TypeError('Module extensions must be an array of strings')
  }
  const root = typeof directory === 'string' ? resolve(directory) : fileURLToPath(directory)
  const allowedExtensions = new Set(extensions)
  const matches = (name: string) => {
    const extension = extname(name)
    return allowedExtensions.has(extension) && name.endsWith(`.${suffix}${extension}`)
  }
  return { root, suffix, matches }
}

function moduleFile(root: string, scanRoot: string, relativePath: string, suffix: string): ModuleFile {
  const file = {
    absolutePath: join(root, relativePath),
    relativePath,
    stem: relativePath.slice(0, -(suffix.length + extname(relativePath).length + 1)),
  }
  // Keep the requested path for diagnostics and pin imports to the directory that was inspected.
  if (scanRoot !== root) scannedImportPaths.set(file, join(scanRoot, relativePath))
  return file
}

export async function scanModules(options: LoadModulesOptions): Promise<readonly ModuleFile[]> {
  const { root, suffix, matches } = moduleSource(options)
  const scanRoot = await realpath(root)
  // Surface errors opening the scan root before checking for matches.
  const handle = await opendir(scanRoot)
  await handle.close()

  let scanError: NodeJS.ErrnoException | null = null
  const files = await glob('**/*', {
    cwd: scanRoot,
    dot: true,
    nocase: false,
    withFileTypes: true,
    ignore: {
      childrenIgnored: (entry) => entry.isSymbolicLink(),
      ignored: entry => !entry.isFile() || !matches(entry.name),
    },
    fs: {
      readdir(path, options, callback) {
        readdir(path, options, (error, entries) => {
          scanError ??= error
          callback(error, entries)
        })
      },
    },
  })
  if (scanError) throw scanError
  return files.map(file => file.relativePosix()).sort().map(path => moduleFile(root, scanRoot, path, suffix))
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error
}

export async function resolveModuleFiles(
  options: LoadModulesOptions, relativePaths: readonly string[],
): Promise<readonly ModuleFile[]> {
  const { root, suffix, matches } = moduleSource(options)
  const paths = Array.isArray(relativePaths) ? Array.from<unknown>(relativePaths) : undefined
  if (!paths?.every(path => typeof path === 'string')) {
    throw new TypeError('Module paths must be an array of strings')
  }
  const scanRoot = await realpath(root).catch(ignoreMissing)
  if (!scanRoot) return []

  const directories = new Map<string, boolean>()
  const selected: ModuleFile[] = []
  for (const relativePath of paths) {
    const parts = relativePath.split('/')
    if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\0')
      || (sep !== '/' && (part.includes(sep) || part.includes(':'))))) continue
    const name = parts.pop()!
    if (!matches(name)) continue

    let parent = scanRoot
    let directoryExists = true
    for (const part of parts) {
      parent = join(parent, part)
      if (!directories.has(parent)) {
        const entry = await lstat(parent).catch(ignoreMissing)
        directories.set(parent, entry?.isDirectory() ?? false)
      }
      if (!directories.get(parent)) {
        directoryExists = false
        break
      }
    }
    if (!directoryExists) continue
    const candidate = join(parent, name)
    if ((await lstat(candidate).catch(ignoreMissing))?.isFile()
      && await realpath(candidate).catch(ignoreMissing) === candidate) {
      selected.push(moduleFile(root, scanRoot, relativePath, suffix))
    }
  }
  return selected
}

export async function importModules<T>(
  files: readonly ModuleFile[],
  decode: (value: unknown, file: ModuleFile) => T | Promise<T>,
  signal?: AbortSignal,
  { stopWaitingOnAbort = false }: { stopWaitingOnAbort?: boolean } = {},
): Promise<readonly { file: ModuleFile; value: T }[]> {
  signal?.throwIfAborted()
  const wait = <Value>(work: Value | Promise<Value>) =>
    stopWaitingOnAbort ? waitForSignal(Promise.resolve(work), signal) : work
  const modules: { file: ModuleFile; value: T }[] = []
  for (const file of files) {
    try {
      const importPath = scannedImportPaths.get(file) ?? file.absolutePath
      const namespace: { default?: unknown } = await wait(import(pathToFileURL(importPath).href))
      signal?.throwIfAborted()
      if (!Object.hasOwn(namespace, 'default')) throw new TypeError('A default export is required')
      modules.push({ file, value: await wait(decode(namespace.default, file)) })
    } catch (cause) {
      signal?.throwIfAborted()
      const detail = cause instanceof Error ? `: ${cause.message}` : ''
      throw new Error(`Failed to load ${file.relativePath}${detail}`, { cause })
    }
    signal?.throwIfAborted()
  }
  return modules
}

export async function loadModules<T>(
  options: LoadModulesOptions,
  decode: (value: unknown, file: ModuleFile) => T | Promise<T>,
): Promise<readonly { file: ModuleFile; value: T }[]> {
  return importModules(await scanModules(options), decode)
}
