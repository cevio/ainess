import { isRscIdentifier } from '@ainess/rsc/manifest'

export const WEB_MANIFEST = 'web-manifest.json'

export interface WebManifest {
  readonly version: 1
  readonly build: { readonly moduleId: string; readonly buildId: string }
  readonly mode: 'development' | 'production'
  readonly layoutId: 'root'
  readonly controllerDirectory: 'controllers'
  readonly layoutEntry: 'layout.mjs'
  readonly rscDirectory: 'rsc'
  readonly assetBase: string
  readonly clientEntry: string
  readonly clientAssets: readonly string[]
  readonly publicAssets: readonly string[]
  readonly importMap: { readonly imports: Readonly<Record<string, string>> }
  readonly pages: readonly { readonly path: string; readonly entryId: string }[]
}

export function webAssetBase(moduleId: string, buildId: string): string {
  return `/_ainess/web/${moduleId}/${buildId}`
}

export function encodeWebAssetPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

export function webMode(): WebManifest['mode'] {
  return process.env.NODE_ENV === 'production' ? 'production' : 'development'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isAssetPath(value: unknown): value is string {
  return typeof value === 'string' && !/[\\*?#\u0000-\u001f\uD800-\uDFFF]/u.test(value) &&
    value.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function parseAssets(value: unknown): Set<string> {
  if (!Array.isArray(value)) throw new TypeError('Invalid web manifest asset list')
  const paths = new Set<string>()
  for (const path of value) {
    if (!isAssetPath(path) || paths.has(path)) throw new TypeError('Invalid web manifest asset list')
    paths.add(path)
  }
  return paths
}

export function parseWebManifest(value: unknown): WebManifest {
  if (!isRecord(value) || value.version !== 1 || value.layoutId !== 'root' ||
    value.controllerDirectory !== 'controllers' || value.layoutEntry !== 'layout.mjs' || value.rscDirectory !== 'rsc' ||
    (value.mode !== 'production' && value.mode !== 'development') ||
    !isRecord(value.build) || !isRscIdentifier(value.build.moduleId) || !isRscIdentifier(value.build.buildId)) {
    throw new TypeError('Invalid web manifest')
  }
  const base = webAssetBase(value.build.moduleId, value.build.buildId)
  const paths = parseAssets(value.clientAssets)
  const publicPaths = parseAssets(value.publicAssets)
  const urls = new Set([...paths].map(path => `${base}/${encodeWebAssetPath(path)}`))
  if (value.assetBase !== base || [...paths].some(path => !path.startsWith('client/')) ||
    [...publicPaths].some(path => path.split('/')[0] === '_ainess') ||
    typeof value.clientEntry !== 'string' || !urls.has(value.clientEntry) ||
    !isRecord(value.importMap) || !isRecord(value.importMap.imports) ||
    Object.values(value.importMap.imports).some(url => typeof url !== 'string' || !urls.has(url))) {
    throw new TypeError('Invalid web manifest browser assets')
  }
  const { pages } = value
  if (!Array.isArray(pages) || !pages.length) throw new TypeError('Invalid web manifest pages')
  for (const page of pages) {
    if (!isRecord(page) || typeof page.path !== 'string' || !page.path.startsWith('/') ||
      /[?#\\]/.test(page.path) || !isRscIdentifier(page.entryId)) {
      throw new TypeError('Invalid web manifest pages')
    }
  }
  return value as unknown as WebManifest
}
