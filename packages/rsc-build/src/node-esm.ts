import type { Plugin } from 'esbuild'
import { defaultModuleResolution } from './default-resolution.js'

const namespace = 'ainess-node-external-require'
const nodeRequire = 'ainess:node-require'

/** Preserve Node's require semantics for dependencies left external in an ESM bundle. */
export function nodeExternalRequires(): Plugin {
  return {
    name: namespace,
    setup(builder) {
      if (builder.initialOptions.platform !== 'node' || builder.initialOptions.format !== 'esm') return
      builder.onResolve({ filter: /^[^./]/ }, async args => {
        if (args.namespace === namespace && args.path === nodeRequire) return { path: nodeRequire, namespace }
        if (args.kind !== 'require-call' || args.pluginData === defaultModuleResolution) return
        const { path, external, warnings } = await builder.resolve(args.path, {
          kind: args.kind, importer: args.importer, namespace: args.namespace, resolveDir: args.resolveDir,
          pluginData: defaultModuleResolution,
        })
        if (external) return { path, namespace, warnings }
      })
      builder.onLoad({ filter: /.*/, namespace }, ({ path }) => ({
        contents: path === nodeRequire
          ? "import { createRequire } from 'node:module'; export default createRequire(import.meta.url)"
          : `import load from '${nodeRequire}'; module.exports = load(${JSON.stringify(path)})`,
        loader: 'js',
      }))
    },
  }
}
