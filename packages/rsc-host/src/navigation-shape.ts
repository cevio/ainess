import { isRscIdentifier } from '@ainess/rsc/manifest'
import type { RscHostImportMap } from './document.js'
import type { RscHostBrowserBuild } from './page-shape.js'

export const rscNavigationMediaType = 'application/vnd.ainess.rsc-navigation.v1'
export const rscSlotHeader = 'x-ainess-rsc-slot'

export interface RscNavigationMetadata {
  readonly page: string
  readonly clientEntry: string
  readonly mode: 'development' | 'production'
  readonly builds: readonly RscHostBrowserBuild[]
  readonly totalSlots: number
  readonly slots: readonly number[]
  readonly slotStyles: readonly (readonly string[])[]
  readonly importMap?: RscHostImportMap
  readonly actionPath?: string
  readonly title?: string
  readonly lang?: string
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isBuild(value: unknown): value is RscHostBrowserBuild {
  return record(value) && isRscIdentifier(value.moduleId) && isRscIdentifier(value.buildId) &&
    typeof value.url === 'string'
}

function stringMap(value: unknown): value is Record<string, string> {
  return record(value) && Object.values(value).every(entry => typeof entry === 'string')
}

function isImportMap(value: unknown): value is RscHostImportMap {
  return record(value) && (value.imports === undefined || stringMap(value.imports)) &&
    (value.scopes === undefined || (record(value.scopes) && Object.values(value.scopes).every(stringMap)))
}

export function parseRscNavigationMetadata(value: unknown): RscNavigationMetadata {
  if (!record(value)) throw new TypeError('Expected RSC navigation metadata')
  const { page, clientEntry, mode, builds, totalSlots, slots, slotStyles, actionPath, title, lang, importMap } = value
  if (typeof page !== 'string' || typeof clientEntry !== 'string' || (mode !== 'development' && mode !== 'production') ||
    typeof totalSlots !== 'number' || !Number.isSafeInteger(totalSlots) || totalSlots < 0 ||
    !Array.isArray(builds) || !builds.every(isBuild) || !Array.isArray(slots) ||
    !slots.every(index => Number.isSafeInteger(index) && index >= 0 && index < totalSlots) ||
    new Set(slots).size !== slots.length || !Array.isArray(slotStyles) || slotStyles.length !== slots.length ||
    !slotStyles.every(styles => Array.isArray(styles) && styles.every(style => typeof style === 'string')) ||
    (importMap !== undefined && !isImportMap(importMap)) || (actionPath !== undefined && typeof actionPath !== 'string') ||
    (title !== undefined && typeof title !== 'string') ||
    (lang !== undefined && typeof lang !== 'string')) {
    throw new TypeError('Invalid RSC navigation metadata')
  }
  return { page, clientEntry, mode, builds, totalSlots, slots, slotStyles, actionPath, title, lang, importMap }
}
