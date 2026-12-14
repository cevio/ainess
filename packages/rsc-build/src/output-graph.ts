import type { Metafile } from 'esbuild'

export function reachableOutputs(
  graph: Metafile['outputs'], roots: readonly string[], mode: 'all' | 'static' = 'all',
) {
  const paths = new Set(roots)
  for (const path of paths) {
    // CSS url()s can have a query or fragment without a matching output key.
    for (const edge of graph[path]?.imports ?? []) {
      if (!edge.external && (mode === 'all' || edge.kind === 'import-statement')) paths.add(edge.path)
    }
  }
  return paths
}
