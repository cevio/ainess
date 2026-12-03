import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { waitForSignal } from '@ainess/runtime/abort'
import type { VerifiedRscArtifact } from './artifact.js'
import type { RscFunctionInvoker } from './functions.js'
import { assertRscCompatibility, RSC_FLIGHT_RUNTIME } from './manifest.js'
import type { LoadedRscRenderer } from './modules.js'
import { createRscRenderer, type RscRendererOptions } from './renderer.js'

/** Called with a verified handle or by a locally spawned Worker trusted by its parent. */
export async function importRscRenderer<Input, RequestContext>(
  { root, manifest }: VerifiedRscArtifact, signal?: AbortSignal,
): Promise<LoadedRscRenderer<Input, RequestContext>> {
  assertRscCompatibility(manifest.runtime, RSC_FLIGHT_RUNTIME)
  signal?.throwIfAborted()
  try {
    // Node keeps evaluating the shared module when a caller stops waiting for its top-level await.
    const loading = import(pathToFileURL(join(root, manifest.targets.server)).href)
    const entry = await waitForSignal(loading, signal) as {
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
  }
}
