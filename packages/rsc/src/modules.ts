import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertVerifiedRscArtifact, openRscArtifact, type VerifiedRscArtifact } from './artifact.js'
import type { RscClientBuild } from './flight/modules.js'
import type { RscFunctionInvoker } from './functions.js'
import { importRscRenderer } from './load-renderer.js'
import { RSC_FLIGHT_RUNTIME, assertRscCompatibility, type RscManifest } from './manifest.js'
import type { RscRenderer } from './renderer.js'

export interface RscModuleLoadOptions {
  readonly signal?: AbortSignal
}

export interface LoadedRscRenderer<Input = unknown, RequestContext = unknown> extends RscRenderer<Input, RequestContext> {
  readonly manifest: RscManifest
  readonly functions?: RscFunctionInvoker<RequestContext>
}

export interface RscBrowserBuild {
  readonly moduleId: string
  readonly buildId: string
  readonly url: string
}

export interface RscBuildAssets {
  readonly browserBuild?: RscBrowserBuild
  readonly ssrBuild?: RscClientBuild
  readonly styles: readonly string[]
}

/** Loads an immutable artifact in the application's React Server Component environment. */
export async function loadRscRenderer<Input = unknown, RequestContext = unknown>(
  directory: string, options: RscModuleLoadOptions = {},
): Promise<LoadedRscRenderer<Input, RequestContext>> {
  const artifact = await openRscArtifact(directory, options)
  return importRscRenderer(artifact, options.signal)
}

function ssrBuild({ root, manifest }: VerifiedRscArtifact): RscClientBuild | undefined {
  const { moduleId, buildId, targets } = manifest
  if (targets.ssr === undefined) return undefined
  const url = pathToFileURL(join(root, targets.ssr)).href
  return { moduleId, buildId, load: () => import(url) }
}

/** Prepares the SSR index of a verified artifact for a host's client module resolver. */
export async function loadRscSsrBuild(
  directory: string, options: RscModuleLoadOptions = {},
): Promise<RscClientBuild | undefined> {
  const artifact = await openRscArtifact(directory, options)
  assertRscCompatibility(artifact.manifest.runtime, RSC_FLIGHT_RUNTIME)
  options.signal?.throwIfAborted()
  return ssrBuild(artifact)
}

/** Projects a verified artifact using the resource URL chosen by its host. */
export function getRscBuildAssets(artifact: VerifiedRscArtifact, assetBase: string): RscBuildAssets {
  assertVerifiedRscArtifact(artifact)
  const { manifest } = artifact
  const { moduleId, buildId, targets, styles = [] } = manifest
  assertRscCompatibility(manifest.runtime, RSC_FLIGHT_RUNTIME)
  const base = assetBase.replace(/\/$/, '')
  const url = (path: string) => `${base}/${path.split('/').map(encodeURIComponent).join('/')}`
  const browserBuild = targets.browser ? Object.freeze({ moduleId, buildId, url: url(targets.browser) }) : undefined
  const ssr = ssrBuild(artifact)
  return Object.freeze({ browserBuild, ssrBuild: ssr && Object.freeze(ssr), styles: Object.freeze(styles.map(url)) })
}
