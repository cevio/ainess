import { addAbortListener } from 'node:events'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { verifyRscArtifact } from './artifact.js'
import type { RscClientBuild } from './flight/modules.js'
import type { RscFunctionInvoker } from './functions.js'
import { RSC_FLIGHT_RUNTIME, assertRscCompatibility, type RscManifest } from './manifest.js'
import { createRscRenderer, type RscRenderer, type RscRendererOptions } from './renderer.js'

export interface RscModuleLoadOptions {
  readonly signal?: AbortSignal
}

export interface LoadedRscRenderer<Input = unknown, RequestContext = unknown> extends RscRenderer<Input, RequestContext> {
  readonly manifest: RscManifest
  readonly functions?: RscFunctionInvoker<RequestContext>
}

async function openArtifact(directory: string, options: RscModuleLoadOptions) {
  const root = resolve(directory)
  const manifest = await verifyRscArtifact(root, options)
  assertRscCompatibility(manifest.runtime, RSC_FLIGHT_RUNTIME)
  return { root, manifest }
}

/** Loads an immutable artifact in the application's React Server Component environment. */
export async function loadRscRenderer<Input = unknown, RequestContext = unknown>(
  directory: string, options: RscModuleLoadOptions = {},
): Promise<LoadedRscRenderer<Input, RequestContext>> {
  const { root, manifest } = await openArtifact(directory, options)
  const { signal } = options
  signal?.throwIfAborted()
  let cancellation: Disposable | undefined
  try {
    let loading = import(pathToFileURL(join(root, manifest.targets.server)).href)
    if (signal) {
      // Node keeps evaluating the shared module when a caller stops waiting for its top-level await.
      const cancelled = new Promise<never>((_, reject) => {
        cancellation = addAbortListener(signal, () => reject(signal.reason))
      })
      loading = Promise.race([loading, cancelled])
    }
    const entry = await loading as {
      render?: unknown; invoke?: unknown; functionIds?: unknown
    }
    signal?.throwIfAborted()
    if (typeof entry.render !== 'function') throw new TypeError('Expected an RSC render function export')
    const render = entry.render as RscRendererOptions<Input, RequestContext>['render']
    const renderer = { manifest, ...createRscRenderer({ manifest, render }) }
    if (manifest.functions === undefined && entry.functionIds === undefined) return renderer
    const { functionIds, invoke } = entry
    const declared = new Set<unknown>(manifest.functions)
    if (!manifest.functions || !Array.isArray(functionIds) || typeof invoke !== 'function' ||
      functionIds.length !== declared.size || !functionIds.every(id => declared.delete(id)) || declared.size !== 0) {
      throw new TypeError('RSC server function declarations do not match the artifact manifest')
    }
    return { ...renderer, functions: { invoke: invoke as RscFunctionInvoker<RequestContext>['invoke'] } }
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  } finally {
    cancellation?.[Symbol.dispose]()
  }
}

/** Prepares the SSR index of a verified artifact for a host's client module resolver. */
export async function loadRscSsrBuild(
  directory: string, options: RscModuleLoadOptions = {},
): Promise<RscClientBuild | undefined> {
  const { root, manifest } = await openArtifact(directory, options)
  options.signal?.throwIfAborted()
  if (manifest.targets.ssr === undefined) return undefined
  const url = pathToFileURL(join(root, manifest.targets.ssr)).href
  return { moduleId: manifest.moduleId, buildId: manifest.buildId, load: () => import(url) }
}
