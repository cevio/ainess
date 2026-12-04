import { isAbortFromSignal } from '@ainess/runtime/abort'
import { build, type BuildOptions, type BuildResult } from 'esbuild'

/** Runs a compilation and unwraps diagnostics that all belong to the caller's cancellation. */
export async function buildWithSignal<Options extends BuildOptions>(
  options: Parameters<typeof build<Options>>[0], signal?: AbortSignal,
): Promise<BuildResult<Options>> {
  signal?.throwIfAborted()
  const result = await build<Options>(options).catch((error: unknown) => {
    const diagnostics = error instanceof Error && 'errors' in error ? error.errors : undefined
    if (signal?.aborted && Array.isArray(diagnostics) && diagnostics.length &&
      diagnostics.every(({ detail }) => isAbortFromSignal(detail, signal))) {
      throw signal.reason
    }
    throw error
  })
  signal?.throwIfAborted()
  return result
}
