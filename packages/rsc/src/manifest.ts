import { flightVersions } from './flight/generated-runtime.js'

export const RSC_MANIFEST = 'rsc-manifest.json'

export interface RscRuntimeCompatibility {
  readonly format: string
  readonly react: string
  readonly reactDom: string
  readonly flight: string
}

export const RSC_FLIGHT_RUNTIME = Object.freeze({
  format: 'ainess-webpack-flight-v1',
  ...flightVersions,
} satisfies RscRuntimeCompatibility)

export interface RscArtifactFile {
  readonly path: string
  readonly sha256: string
  readonly size: number
  readonly public?: true
}

export interface RscArtifactTargets {
  readonly server: string
  readonly ssr?: string
  readonly browser?: string
}

export interface RscManifest {
  readonly version: 1
  readonly moduleId: string
  readonly buildId: string
  readonly runtime: RscRuntimeCompatibility
  readonly entries: readonly string[]
  readonly functions?: readonly string[]
  /** Public stylesheets in cascade order. Omit when the build has no page styles. */
  readonly styles?: readonly string[]
  readonly targets: RscArtifactTargets
  readonly files: readonly RscArtifactFile[]
}

export function isRscIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`RSC manifest ${label} must be an object`)
  }
  return { ...value }
}

function identifier(value: unknown, label: string): string {
  if (!isRscIdentifier(value)) throw new TypeError(`RSC manifest ${label} is not a valid identifier`)
  return value
}

function runtimeValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '' || value !== value.trim()) {
    throw new TypeError(`RSC manifest runtime.${label} must be a non-empty string`)
  }
  return value
}

function parseRuntime(value: unknown): RscRuntimeCompatibility {
  const { format, react, reactDom, flight } = record(value, 'runtime')
  return Object.freeze({
    format: runtimeValue(format, 'format'),
    react: runtimeValue(react, 'react'),
    reactDom: runtimeValue(reactDom, 'reactDom'),
    flight: runtimeValue(flight, 'flight'),
  })
}

function artifactPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.split('/').some((part) =>
    !part || /[<>:"\\|?*\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(part) || /[. ]$/.test(part))) {
    throw new TypeError(`RSC manifest ${label} must be a safe relative file path`)
  }
  return value
}

function parseFiles(value: unknown): Map<string, RscArtifactFile> {
  if (!Array.isArray(value)) throw new TypeError('RSC manifest files must be an array')
  const files = new Map<string, RscArtifactFile>()
  for (const item of value) {
    const { path: input, sha256, size, public: isPublic } = record(item, 'file')
    const path = artifactPath(input, 'file path')
    if (path === RSC_MANIFEST) throw new TypeError(`RSC manifest file path is reserved: ${path}`)
    if (files.has(path)) throw new TypeError(`RSC manifest contains a duplicate file path: ${path}`)
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new TypeError(`RSC manifest file sha256 must be lowercase hexadecimal: ${path}`)
    }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw new TypeError(`RSC manifest file size must be a non-negative safe integer: ${path}`)
    }
    if (isPublic !== undefined && isPublic !== true) {
      throw new TypeError(`RSC manifest file public flag must be true when specified: ${path}`)
    }
    files.set(path, Object.freeze({ path, sha256, size, ...(isPublic === true ? { public: true } : {}) }))
  }
  return files
}

function parseTargets(value: unknown, files: ReadonlyMap<string, RscArtifactFile>): RscArtifactTargets {
  const { server, ssr, browser } = record(value, 'targets')
  function target(input: unknown, name: keyof RscArtifactTargets): string {
    if (typeof input !== 'string') throw new TypeError(`RSC manifest target ${name} must be a safe relative file path`)
    const file = files.get(input)
    if (!file) throw new TypeError(`RSC manifest target ${name} must be a declared file: ${input}`)
    const shouldBePublic = name === 'browser'
    if (Boolean(file.public) !== shouldBePublic) {
      throw new TypeError(`RSC manifest target ${name} must be ${shouldBePublic ? 'public' : 'private'}: ${file.path}`)
    }
    return file.path
  }
  return Object.freeze({
    server: target(server, 'server'),
    ...(ssr === undefined ? {} : { ssr: target(ssr, 'ssr') }),
    ...(browser === undefined ? {} : { browser: target(browser, 'browser') }),
  })
}

function parseStyles(value: unknown, files: ReadonlyMap<string, RscArtifactFile>): readonly string[] {
  if (!Array.isArray(value)) throw new TypeError('RSC manifest styles must be an array')
  const styles = new Set<string>()
  for (const path of value) {
    if (typeof path !== 'string' || !files.get(path)?.public) {
      throw new TypeError('RSC manifest styles must reference declared public files')
    }
    if (styles.has(path)) throw new TypeError(`Duplicate RSC manifest stylesheet: ${path}`)
    styles.add(path)
  }
  return Object.freeze([...styles])
}

export function parseRscManifest(value: unknown): RscManifest {
  const { version, moduleId, buildId, runtime, entries, functions, styles, targets, files: declarations } =
    record(value, 'root')
  if (version !== 1) throw new TypeError('Unsupported RSC manifest version')
  const files = parseFiles(declarations)
  return Object.freeze({
    version,
    moduleId: identifier(moduleId, 'moduleId'),
    buildId: identifier(buildId, 'buildId'),
    runtime: parseRuntime(runtime),
    entries: identifiers(entries, 'entries'),
    ...(functions === undefined ? {} : { functions: identifiers(functions, 'functions') }),
    ...(styles === undefined ? {} : { styles: parseStyles(styles, files) }),
    targets: parseTargets(targets, files),
    files: Object.freeze([...files.values()]),
  })
}

function identifiers(input: unknown, field: 'entries' | 'functions'): readonly string[] {
  if (!Array.isArray(input) || input.length === 0) throw new TypeError(`RSC manifest ${field} must be a non-empty array`)
  const values = Array.from(input, (value) => identifier(value, field === 'entries' ? 'entry' : 'function'))
  if (values.length !== new Set(values).size) throw new TypeError(`RSC manifest ${field} contain a duplicate`)
  return Object.freeze(values)
}

export function assertRscCompatibility(actual: RscRuntimeCompatibility, expected: RscRuntimeCompatibility): void {
  for (const key of ['format', 'react', 'reactDom', 'flight'] as const) {
    if (actual[key] !== expected[key]) {
      throw new Error(`Incompatible RSC runtime ${key}: expected ${expected[key]}, received ${actual[key]}`)
    }
  }
}
