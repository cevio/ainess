import { AsyncLocalStorage } from 'node:async_hooks'
import { addAbortListener } from 'node:events'
import { resolve } from 'node:path'
import type { HttpRouteMiddleware } from '@ainess/http'
import { RscFunctionError, type RscFunctionInvoker, type RscRenderer } from '@ainess/rsc'
import { isVerifiedRscArtifact, openRscArtifact, type VerifiedRscArtifact } from '@ainess/rsc/artifact'
import { createRscClientModuleLoader } from '@ainess/rsc/flight/modules'
import { createRscAssetHandler } from '@ainess/rsc/http'
import { isRscIdentifier, type RscManifest } from '@ainess/rsc/manifest'
import { getRscBuildAssets, type RscBrowserBuild } from '@ainess/rsc/modules'
import { waitForSignal } from '@ainess/runtime/abort'

export interface RscHostBuild {
  readonly directory: string
  readonly artifact?: VerifiedRscArtifact
  readonly renderer: RscRenderer
  readonly functions?: RscFunctionInvoker
}

interface BuildIdentity {
  readonly moduleId: string
  readonly buildId: string
}

export type RscHostBuildResolver = (
  target: BuildIdentity, options: { readonly signal: AbortSignal },
) => Promise<RscHostBuild | undefined>

type ClientModuleLoader = ReturnType<typeof createRscClientModuleLoader>
const loadUnknownClientModule = createRscClientModuleLoader([])

interface BuildRecord {
  readonly manifest: RscManifest
  readonly browser?: RscBrowserBuild
  readonly styles: readonly string[]
  readonly entries: ReadonlySet<string>
  readonly functionIds: ReadonlySet<string>
  readonly renderer: RscRenderer
  readonly functions?: RscFunctionInvoker
  readonly assets: HttpRouteMiddleware
  readonly loadClientModule: ClientModuleLoader
}

type BuildOutcome = { build: BuildRecord | undefined } | { error: unknown }
type BuildWaiters = Set<(outcome: BuildOutcome) => void>

function waitForBuild(waiters: BuildWaiters, signal?: AbortSignal): Promise<BuildRecord | undefined> {
  return new Promise((resolve, reject) => {
    const subscription = signal && addAbortListener(signal, () => {
      waiters.delete(settle)
      reject(signal.reason)
    })
    function settle(outcome: BuildOutcome) {
      subscription?.[Symbol.dispose]()
      if ('error' in outcome) reject(outcome.error)
      else resolve(outcome.build)
    }
    waiters.add(settle)
  })
}

interface RscHostBuilds extends RscFunctionInvoker {
  lookup(target: BuildIdentity): BuildRecord | undefined
  resolve(target: BuildIdentity, signal: AbortSignal): Promise<BuildRecord | undefined>
  readonly loadClientModule: ClientModuleLoader
  assets(...args: [...Parameters<HttpRouteMiddleware>, signal?: AbortSignal]): Promise<void>
}

export function assertRscHostLiteralPath(path: string, label: string): void {
  if (typeof path !== 'string' || !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/.test(path) ||
    path.split('/').some(segment => segment === '.' || segment === '..')) {
    throw new TypeError(`${label} must be a literal absolute URL path made of unreserved segments`)
  }
}

export async function prepareRscHostBuilds(
  builds: readonly RscHostBuild[], assetsPath: string, signal?: AbortSignal,
  dynamic?: { readonly resolveBuild: RscHostBuildResolver; readonly signal: AbortSignal },
): Promise<RscHostBuilds> {
  signal?.throwIfAborted()
  assertRscHostLiteralPath(assetsPath, 'RSC host asset path')
  const records = new Map<string, BuildRecord>()
  const pending = new Map<string, BuildWaiters>()
  for (const build of builds) {
    const record = await loadBuild(build, assetsPath, signal)
    const key = buildKey(record.manifest)
    if (records.has(key)) throw new TypeError(`Duplicate RSC host build ${key}`)
    records.set(key, record)
  }
  signal?.throwIfAborted()

  // Shared resolution belongs to the host context, independently of the initiating HTTP request.
  const startResolution = dynamic && AsyncLocalStorage.bind((target: BuildIdentity, key: string, waiters: BuildWaiters) => {
    const { signal, resolveBuild } = dynamic
    const work = Promise.resolve().then(async () => {
      signal.throwIfAborted()
      const registration = await resolveBuild(target, { signal })
      signal.throwIfAborted()
      if (registration === undefined) return undefined
      const record = await loadBuild(registration, assetsPath, signal)
      signal.throwIfAborted()
      const actual = buildKey(record.manifest)
      if (actual !== key) throw new TypeError(`RSC host resolved ${actual} for ${key}`)
      records.set(key, record)
      return record
    })
    function settle(outcome: BuildOutcome) {
      pending.delete(key)
      for (const notify of waiters) notify(outcome)
      waiters.clear()
    }
    void waitForSignal(work, signal).then(build => settle({ build }), error => settle({ error }))
  })

  function lookup(target: BuildIdentity): BuildRecord | undefined {
    return records.get(buildKey(target))
  }

  async function resolveBuild({ moduleId, buildId }: BuildIdentity, caller?: AbortSignal) {
    caller?.throwIfAborted()
    if (!isRscIdentifier(moduleId) || !isRscIdentifier(buildId)) return undefined
    const target = { moduleId, buildId }
    const key = buildKey(target)
    const record = records.get(key)
    if (record || !startResolution) return record

    let loading = pending.get(key)
    if (!loading) {
      loading = new Set()
      pending.set(key, loading)
      startResolution(target, key, loading)
    }
    return waitForBuild(loading, caller)
  }

  return {
    lookup,
    resolve: resolveBuild,
    loadClientModule(id) {
      // Route by build identity. The shared loader still validates the full Flight reference.
      const [moduleId, buildId] = typeof id === 'string' ? id.split('/', 2) : []
      return (lookup({ moduleId, buildId })?.loadClientModule ?? loadUnknownClientModule)(id)
    },
    async invoke(request) {
      request.signal?.throwIfAborted()
      const build = lookup(request.target)
      if (!build) throw new RscFunctionError('BUILD_MISMATCH', 'Unknown RSC host build')
      if (!build.functions || !build.functionIds.has(request.target.functionId)) {
        throw new RscFunctionError('FUNCTION_NOT_FOUND', 'Unknown RSC host server function')
      }
      return build.functions.invoke(request)
    },
    async assets(request, next, signal) {
      const target = assetTarget(request.path, assetsPath)
      if (!target) return request.throw(404)
      const params = request.params
      const decodedPath = params['*']
      const directory = `${buildKey(target)}/`
      if (!decodedPath?.startsWith(directory) || decodedPath.length === directory.length) return request.throw(404)
      const build = await resolveBuild(target, signal)
      if (signal?.aborted || request.res.destroyed) return
      if (!build) return request.throw(404)
      request.params = { ...params, '*': decodedPath.slice(directory.length) }
      try {
        return await build.assets(request, next)
      } finally {
        request.params = params
      }
    },
  }
}

async function loadBuild(build: RscHostBuild, assetsPath: string, signal?: AbortSignal): Promise<BuildRecord> {
  const { directory, artifact: verified, renderer, functions } = build
  if (typeof renderer?.render !== 'function' || (functions !== undefined && typeof functions?.invoke !== 'function')) {
    throw new TypeError('RSC host build requires a renderer and accepts an optional function invoker')
  }
  const local = isVerifiedRscArtifact(verified) ? verified : undefined
  if (local && resolve(directory) !== local.root) {
    throw new TypeError('RSC host build directory does not match its artifact')
  }
  const artifact = local ?? await openRscArtifact(directory, { signal })
  const { root, manifest } = artifact
  const { entries } = manifest
  const prefix = `${assetsPath}/${buildKey(manifest)}`
  const { browserBuild, ssrBuild, styles } = getRscBuildAssets(artifact, prefix)
  return {
    manifest,
    browser: browserBuild,
    styles,
    entries: new Set(entries),
    functionIds: new Set(manifest.functions),
    renderer,
    functions,
    assets: createRscAssetHandler(root, manifest),
    loadClientModule: ssrBuild ? createRscClientModuleLoader([ssrBuild]) : loadUnknownClientModule,
  }
}

function buildKey({ moduleId, buildId }: BuildIdentity): string {
  return `${moduleId}/${buildId}`
}

function assetTarget(pathname: string, assetsPath: string): BuildIdentity | undefined {
  const prefix = `${assetsPath}/`
  if (!pathname.startsWith(prefix)) return undefined
  // Use the original boundaries so an encoded slash cannot create an identity segment.
  const [module, build] = pathname.slice(prefix.length).split('/', 2)
  if (!module || !build) return undefined
  try {
    return { moduleId: decodeURIComponent(module), buildId: decodeURIComponent(build) }
  } catch {
    return undefined
  }
}
