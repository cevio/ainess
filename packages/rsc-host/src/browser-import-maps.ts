import type { RscHostImportMap } from './document.js'
import { hostImportMapId, pagePayloadId } from './page-shape.js'

type ApplyImportMap = (target: RscHostImportMap | undefined, url: URL) => void
const documents = new WeakMap<Document, ApplyImportMap>()

function entries(value: unknown): [string, unknown][] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected an RSC host import map object')
  }
  return Object.entries(value)
}

function urlLike(specifier: string, base: URL): string | undefined {
  if (/^(?:\/|\.\.?\/)/.test(specifier)) return new URL(specifier, base).href
  return URL.canParse(specifier) ? new URL(specifier).href : undefined
}

function additions(target: RscHostImportMap, base: URL, installed: ReadonlyMap<string, string>) {
  const changes = new Map<string, string>()
  const imports: Record<string, string> = Object.create(null)
  const scopes: Record<string, Record<string, string>> = Object.create(null)
  function read(specifiers: unknown, scope?: string) {
    for (const [name, value] of entries(specifiers)) {
      const key = urlLike(name, base) ?? name
      const href = typeof value === 'string' && urlLike(value, base)
      if (!key || !href || (key.endsWith('/') && !href.endsWith('/'))) {
        throw new TypeError(`Invalid RSC host import map binding for ${name}`)
      }
      const binding = JSON.stringify([scope, key])
      const previous = changes.get(binding) ?? installed.get(binding)
      if (previous === href) continue
      if (previous !== undefined) throw new Error(`Conflicting RSC host import map binding for ${key}`)
      changes.set(binding, href)
      const output = scope === undefined ? imports : (scopes[scope] ??= Object.create(null))
      output[key] = href
    }
  }
  if (target.imports !== undefined) read(target.imports)
  if (target.scopes !== undefined) {
    for (const [scope, specifiers] of entries(target.scopes)) read(specifiers, new URL(scope, base).href)
  }
  return { changes, map: {
    ...(Object.keys(imports).length > 0 && { imports }),
    ...(Object.keys(scopes).length > 0 && { scopes }),
  } }
}

/** Append compatible bindings before any browser modules for the target page start loading. */
export function createRscNavigationImportMaps(document: Document): ApplyImportMap {
  const existing = documents.get(document)
  if (existing) return existing
  const initial = document.querySelector<HTMLScriptElement>(`script[type="importmap"]#${hostImportMapId}`)
  const nonce = initial?.nonce || document.getElementById(pagePayloadId)?.nonce
  const installed = initial?.textContent
    ? additions(JSON.parse(initial.textContent), new URL(document.baseURI), new Map()).changes
    : new Map<string, string>()
  const apply: ApplyImportMap = (target, url) => {
    if (target === undefined) return
    const { changes, map } = additions(target, url, installed)
    if (!changes.size) return
    const script = document.createElement('script')
    script.type = 'importmap'
    if (nonce) script.nonce = nonce
    script.textContent = JSON.stringify(map)
    document.head.append(script)
    for (const [binding, href] of changes) installed.set(binding, href)
  }
  documents.set(document, apply)
  return apply
}
