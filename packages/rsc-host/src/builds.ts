import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { HttpRouteMiddleware } from '@ainess/http'
import { RscFunctionError, RscRenderError, type RscFunctionInvoker, type RscRenderer } from '@ainess/rsc'
import { verifyRscArtifact } from '@ainess/rsc/artifact'
import { createRscClientModuleLoader, type RscClientBuild } from '@ainess/rsc/flight/modules'
import { createRscAssetHandler } from '@ainess/rsc/http'
import { RSC_FLIGHT_RUNTIME, assertRscCompatibility, isRscIdentifier, type RscManifest } from '@ainess/rsc/manifest'

export interface RscHostBuild {
  readonly directory: string
  readonly renderer: RscRenderer
  readonly functions?: RscFunctionInvoker
}

interface BuildIdentity {
  readonly moduleId: string
  readonly buildId: string
}

interface BrowserBuild extends BuildIdentity {
  readonly url: string
}

interface RegisteredBuild {
  readonly manifest: RscManifest
  readonly browser?: BrowserBuild
  readonly styles: readonly string[]
}

interface BuildRecord extends RegisteredBuild {
  readonly entries: ReadonlySet<string>
  readonly functionIds: ReadonlySet<string>
  readonly renderer: RscRenderer
  readonly functions?: RscFunctionInvoker
  readonly assets: HttpRouteMiddleware
  readonly ssr?: RscClientBuild
}

interface RscHostBuilds extends RscRenderer, RscFunctionInvoker {
  lookup(target: BuildIdentity): RegisteredBuild | undefined
  readonly loadClientModule: ReturnType<typeof createRscClientModuleLoader>
  readonly assets: HttpRouteMiddleware
}

export function assertRscHostLiteralPath(path: string, label: string): void {
  if (typeof path !== 'string' || !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/.test(path) ||
    path.split('/').some(segment => segment === '.' || segment === '..')) {
    throw new TypeError(`${label} must be a literal absolute URL path made of unreserved segments`)
  }
}

export async function prepareRscHostBuilds(
  builds: readonly RscHostBuild[], assetsPath: string, signal?: AbortSignal,
): Promise<RscHostBuilds> {
  signal?.throwIfAborted()
  assertRscHostLiteralPath(assetsPath, 'RSC host asset path')
  const records = new Map<string, BuildRecord>()
  const ssrBuilds: RscClientBuild[] = []
  for (const build of builds) {
    const record = await loadBuild(build, assetsPath, signal)
    const key = buildKey(record.manifest)
    if (records.has(key)) throw new TypeError(`Duplicate RSC host build ${key}`)
    records.set(key, record)
    if (record.ssr) ssrBuilds.push(record.ssr)
  }
  signal?.throwIfAborted()

  function lookup(target: BuildIdentity): BuildRecord | undefined {
    return records.get(buildKey(target))
  }

  return {
    lookup,
    loadClientModule: createRscClientModuleLoader(ssrBuilds),
    async render(request) {
      request.signal?.throwIfAborted()
      const build = lookup(request.target)
      if (!build) throw new RscRenderError('BUILD_MISMATCH', 'Unknown RSC host build')
      if (!build.entries.has(request.target.entryId)) {
        throw new RscRenderError('ENTRY_NOT_FOUND', 'Unknown RSC host entry')
      }
      return build.renderer.render(request)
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
    async assets(request, next) {
      const target = assetTarget(request.path, assetsPath)
      const build = target && lookup(target)
      if (!build) return request.throw(404)
      const params = request.params
      const decodedPath = params['*']
      const directory = `${buildKey(build.manifest)}/`
      if (!decodedPath?.startsWith(directory)) return request.throw(404)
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
  const { directory, renderer, functions } = build
  if (typeof renderer?.render !== 'function' || (functions !== undefined && typeof functions?.invoke !== 'function')) {
    throw new TypeError('RSC host build requires a renderer and accepts an optional function invoker')
  }
  const root = resolve(directory)
  const manifest = await verifyRscArtifact(root, { signal })
  assertRscCompatibility(manifest.runtime, RSC_FLIGHT_RUNTIME)
  const { moduleId, buildId, entries, targets } = manifest
  const ssrUrl = targets.ssr && pathToFileURL(resolve(root, targets.ssr)).href
  const prefix = `${assetsPath}/${buildKey(manifest)}`
  const styles = manifest.styles ?? []
  return {
    manifest,
    browser: targets.browser ? Object.freeze({ moduleId, buildId, url: assetUrl(prefix, targets.browser) }) : undefined,
    styles: Object.freeze(styles.map(path => assetUrl(prefix, path))),
    entries: new Set(entries),
    functionIds: new Set(manifest.functions),
    renderer,
    functions,
    assets: createRscAssetHandler(root, manifest),
    ssr: ssrUrl ? { moduleId, buildId, load: () => import(ssrUrl) } : undefined,
  }
}

function buildKey({ moduleId, buildId }: BuildIdentity): string {
  return `${moduleId}/${buildId}`
}

function assetUrl(prefix: string, path: string): string {
  return `${prefix}/${path.split('/').map(encodeURIComponent).join('/')}`
}

function assetTarget(pathname: string, assetsPath: string): BuildIdentity | undefined {
  const prefix = `${assetsPath}/`
  if (!pathname.startsWith(prefix)) return undefined
  // Use the original boundaries so an encoded slash cannot create an identity segment.
  const [module, build] = pathname.slice(prefix.length).split('/', 2)
  if (!module || !build) return undefined
  try {
    const moduleId = decodeURIComponent(module)
    const buildId = decodeURIComponent(build)
    return isRscIdentifier(moduleId) && isRscIdentifier(buildId) ? { moduleId, buildId } : undefined
  } catch {
    return undefined
  }
}
