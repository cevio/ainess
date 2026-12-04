import { lstat, readdir, realpath } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isAbortFromSignal, waitForSignal } from '@ainess/runtime/abort'

export { createFileRouteParser, type FileRouteSegment } from './file-route.js'

export interface ModuleFile {
  readonly absolutePath: string
  readonly relativePath: string
  readonly stem: string
}

const scannedImportPaths = new WeakMap<ModuleFile, string>()
const moduleExtensions = new WeakMap<readonly string[], ReadonlySet<string>>()
const modulePaths = new WeakSet<readonly string[]>()
const defaultExtensions = prepareModuleExtensions(['.js', '.mjs'])

export interface LoadModulesOptions {
  directory: string | URL
  suffix: string
  extensions?: readonly string[]
}

function readStrings(value: unknown, label: string): string[] {
  if (Array.isArray(value)) {
    const items = Array.from<unknown>(value)
    if (items.every(item => typeof item === 'string')) return items
  }
  throw new TypeError(`Module ${label} must be an array of strings`)
}

export function prepareModuleExtensions(value: unknown): readonly string[] {
  const extensions = Object.freeze(readStrings(value, 'extensions'))
  moduleExtensions.set(extensions, new Set(extensions))
  return extensions
}

export function prepareModulePaths(value: unknown, { unique = false }: { unique?: boolean } = {}): readonly string[] {
  const items = readStrings(value, 'paths')
  const paths = Object.freeze(unique ? [...new Set(items)] : items)
  modulePaths.add(paths)
  return paths
}

function moduleSource(
  { directory, suffix, extensions = defaultExtensions }: LoadModulesOptions,
) {
  if (!suffix || suffix.includes('/') || suffix.includes('\\')) {
    throw new TypeError('The module suffix must be a non-empty part of a file name')
  }
  const allowedExtensions = moduleExtensions.get(extensions) ?? new Set(readStrings(extensions, 'extensions'))
  const root = typeof directory === 'string' ? resolve(directory) : fileURLToPath(directory)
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

export async function resolveModuleDirectory(directory: string): Promise<string> {
  if (process.platform !== 'darwin') return realpath(directory)
  let firstInvalid: NodeJS.ErrnoException | undefined
  for (let attempt = 0; ; attempt++) {
    try {
      return await realpath(directory)
    } catch (cause) {
      const error = cause as NodeJS.ErrnoException
      if (error.code === 'ENOENT' && firstInvalid) throw firstInvalid
      // Consecutive lookups can race an atomic release-link replacement on macOS.
      if (error.code !== 'EINVAL' || error.syscall !== 'realpath' || attempt === 2) throw cause
      firstInvalid ??= error
    }
  }
}

export async function scanModules(options: LoadModulesOptions): Promise<readonly ModuleFile[]> {
  const { root, suffix, matches } = moduleSource(options)
  const scanRoot = await resolveModuleDirectory(root)
  const entries = await readdir(scanRoot, { recursive: true, withFileTypes: true })
  return entries.filter(entry => entry.isFile() && matches(entry.name))
    .map(entry => relative(scanRoot, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort()
    .map(path => moduleFile(root, scanRoot, path, suffix))
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error
}

export async function resolveModuleFiles(
  options: LoadModulesOptions, relativePaths: readonly string[],
): Promise<readonly ModuleFile[]> {
  const { root, suffix, matches } = moduleSource(options)
  const paths = modulePaths.has(relativePaths) ? relativePaths : readStrings(relativePaths, 'paths')
  const scanRoot = await resolveModuleDirectory(root).catch(ignoreMissing)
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
      if (!stopWaitingOnAbort || isAbortFromSignal(cause, signal)) signal?.throwIfAborted()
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
