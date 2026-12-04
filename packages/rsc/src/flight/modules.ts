import { isRscIdentifier } from '../manifest.js'

type ClientModule = Readonly<Record<string, unknown>>
type LoadModule = () => unknown

interface RscClientBuildInput {
  readonly moduleId: unknown
  readonly buildId: unknown
  load(): unknown
}

export interface RscClientBuild extends RscClientBuildInput {
  readonly moduleId: string
  readonly buildId: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readClientModules(index: unknown, build: string): ReadonlyMap<string, LoadModule> {
  const modules = isRecord(index) && Object.hasOwn(index, 'clientModules') ? index.clientModules : undefined
  if (!isRecord(modules)) {
    throw new TypeError(`Missing RSC client module index for ${build}`)
  }
  const result = new Map<string, LoadModule>()
  for (const [reference, load] of Object.entries(modules)) {
    if (!isRscIdentifier(reference) || typeof load !== 'function') {
      throw new TypeError(`Invalid RSC client loader for ${build}/${reference}`)
    }
    result.set(reference, load as LoadModule)
  }
  return result
}

/** Resolves Flight references through artifact entry points already approved by the application. */
export function createRscClientModuleLoader(
  builds: readonly RscClientBuildInput[],
): (id: string) => Promise<ClientModule> {
  const registry = new Map<string, () => Promise<ReadonlyMap<string, LoadModule>>>()
  for (const build of builds) {
    const { moduleId, buildId, load } = build
    if (!isRscIdentifier(moduleId) || !isRscIdentifier(buildId)) {
      throw new TypeError('Invalid RSC client build identifier')
    }
    const key = `${moduleId}/${buildId}`
    if (typeof load !== 'function') throw new TypeError(`Invalid RSC index loader for ${key}`)
    if (registry.has(key)) throw new TypeError(`Duplicate RSC client build: ${key}`)
    let index: Promise<ReadonlyMap<string, LoadModule>> | undefined
    registry.set(key, () => index ??= Promise.resolve()
      .then(() => load.call(build))
      .then(result => readClientModules(result, key))
      .catch(error => {
        index = undefined
        throw error
      }))
  }

  return async id => {
    const [moduleId, buildId, reference, extra] = typeof id === 'string' ? id.split('/', 4) : []
    if (extra !== undefined || !isRscIdentifier(moduleId) || !isRscIdentifier(buildId) || !isRscIdentifier(reference)) {
      throw new TypeError('Invalid RSC client reference')
    }
    const key = `${moduleId}/${buildId}`
    const loadIndex = registry.get(key)
    if (!loadIndex) throw new Error(`Unknown RSC client build: ${key}`)
    const load = (await loadIndex()).get(reference)
    if (!load) throw new Error(`Unknown RSC client reference: ${id}`)
    const namespace = await load()
    if (!isRecord(namespace)) throw new TypeError(`Invalid RSC client module: ${id}`)
    return namespace
  }
}
