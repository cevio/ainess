export type FileRouteSegment =
  | { readonly kind: 'static'; readonly value: string }
  | { readonly kind: 'parameter'; readonly name: string }
  | { readonly kind: 'catch-all'; readonly name: string }

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const reservedNames = new Set(['__proto__', 'prototype', 'constructor'])
const groupDirectory = /^\([^()\\]+\)$/

function readSegments(parts: readonly string[], names: Set<string>, invalid: (reason: string) => never) {
  const segments: FileRouteSegment[] = []
  for (const [index, part] of parts.entries()) {
    if (part.startsWith('[') && part.endsWith(']')) {
      const catchAll = part.startsWith('[...')
      const name = part.slice(catchAll ? 4 : 1, -1)
      if (!identifier.test(name) || reservedNames.has(name)) invalid(`invalid parameter name "${name}"`)
      if (names.has(name)) invalid(`duplicate parameter "${name}"`)
      if (catchAll && index !== parts.length - 1) invalid('a catch-all must be the final segment')

      names.add(name)
      segments.push({ kind: catchAll ? 'catch-all' : 'parameter', name })
    } else {
      if (!part || part === '.' || part === '..' || /[\\:*?#{}()[\]]/.test(part)) {
        invalid(`invalid static segment "${part}"`)
      }
      segments.push({ kind: 'static', value: part })
    }
  }
  return segments
}

export function createFileRouteParser(
  prefix = '', source?: string,
): (stem: string, source?: string) => readonly FileRouteSegment[] {
  const invalidPrefix = (reason: string): never => {
    const location = source ? ` in ${source}` : ''
    throw new TypeError(`Invalid file route prefix ${JSON.stringify(prefix)}${location}: ${reason}`)
  }
  if (typeof prefix !== 'string' || (prefix && (!prefix.startsWith('/') || prefix.includes('//')))) {
    invalidPrefix('expected a string starting with / and containing no empty segments')
  }

  const base = prefix.replace(/\/$/, '').slice(1)
  const names = new Set<string>()
  const prefixSegments = base
    ? readSegments(base.split('/'), names, invalidPrefix).map(segment => Object.freeze(segment))
    : []
  const terminalPrefix = prefixSegments.at(-1)?.kind === 'catch-all'

  return (stem, file) => {
    const invalid = (reason: string): never => {
      const location = file ? ` in ${file}` : ''
      throw new TypeError(`Invalid file route ${JSON.stringify(stem)}${location}: ${reason}`)
    }
    const directories = stem.split('/')
    const filename = directories.pop()!
    const parts = directories.filter(part => !groupDirectory.test(part))
    if (filename !== 'index') parts.push(filename)
    if (terminalPrefix && parts.length) invalid('a catch-all must be the final segment')
    return [...prefixSegments, ...readSegments(parts, new Set(names), invalid)]
  }
}
