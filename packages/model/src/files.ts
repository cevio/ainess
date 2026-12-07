import type { BigIntStats } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolveModuleDirectory, scanModules, type LoadModulesOptions } from '@ainess/loader'

export interface ModelFilesOptions extends Omit<LoadModulesOptions, 'suffix'> {
  allowMissing?: boolean
}

export function resolveExistingPath(path: string): Promise<string | undefined> {
  return resolveModuleDirectory(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

interface DirectoryLocation {
  readonly path: string
  readonly stats?: Pick<BigIntStats, 'dev' | 'ino'>
}

export interface DirectorySelection extends DirectoryLocation {
  readonly stats: BigIntStats
}

export async function selectDirectory(location: string): Promise<DirectorySelection> {
  const path = await resolveModuleDirectory(location)
  return { path, stats: await stat(path, { bigint: true }) }
}

export function findDirectory(location: string): Promise<DirectorySelection | undefined> {
  return selectDirectory(location).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

export function sameDirectory(left: DirectoryLocation | undefined, right: DirectoryLocation | undefined): boolean {
  return left?.path === right?.path && left?.stats?.dev === right?.stats?.dev && left?.stats?.ino === right?.stats?.ino
}

export function toJavaScriptPath(path: string): string {
  return path.replace(/\.([mc]?)ts$/, '.$1js')
}

export async function scanModelFiles({ allowMissing, ...options }: ModelFilesOptions) {
  const scan = { ...options, suffix: 'model' }
  try {
    return await scanModules(scan)
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const directory = await stat(options.directory).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== 'ENOENT') throw cause
    })
    // If the scan lost a nested path during a move, rescan the existing Model directory.
    return directory ? scanModules(scan) : []
  }
}
