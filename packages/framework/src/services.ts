import { fileURLToPath } from 'node:url'
import { importModules, prepareModuleExtensions, scanModules } from '@ainess/loader'
import { waitForSignal } from '@ainess/runtime/abort'
import { readServiceDefinition } from './service.js'
import type { ConfiguredPlugin } from './start.js'

const extensions = prepareModuleExtensions(['.js', '.mjs', '.ts', '.mts'])

export function readServiceDirectory(value: string | URL | false | undefined): string | false | undefined {
  if (value === undefined || value === false) return value
  if (value instanceof URL) return fileURLToPath(value)
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError('services must be a directory path, file: URL, or false')
  }
  return value
}

export async function loadServices(directory: string | undefined, signal?: AbortSignal): Promise<ConfiguredPlugin[]> {
  const files = await waitForSignal(scanModules({ directory: directory ?? 'src/services', suffix: 'service', extensions })
    .catch((error: NodeJS.ErrnoException) => {
      // Only the implicit root may be absent. Errors traversing the directory still fail startup.
      if (directory === undefined && error.code === 'ENOENT' && error.syscall === 'realpath') return []
      throw error
    }), signal)
  const sources = new Map<string, string>()
  const modules = await importModules(files, (value, file) => {
    const service = readServiceDefinition(value)
    const previous = sources.get(service.name)
    if (previous !== undefined) {
      throw new Error(`Duplicate service "${service.name}" in ${previous} and ${file.relativePath}`)
    }
    sources.set(service.name, file.relativePath)
    return service
  }, signal, { stopWaitingOnAbort: true })
  return modules.map(({ file, value }) => ({ label: `services/${file.relativePath}`, mount: value.mount }))
}
