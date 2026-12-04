import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, relative, sep } from 'node:path'
import { unescape } from 'node:querystring'
import type { Plugin } from 'esbuild'
import { defaultModuleResolution } from './default-resolution.js'

const localCss = 'ainess-rsc-local-css'
const cssAsset = 'ainess-rsc-css-asset'

function localUrl(url: string) {
  const end = url.search(/[?#]/)
  // Decode only the filename. A literal '%' that starts no encoded byte stays part of the filename.
  return { path: unescape(end < 0 ? url : url.slice(0, end)), suffix: end < 0 ? '' : url.slice(end) }
}

export function rscStyles(root: string, moduleId: string, buildId: string, signal?: AbortSignal): Plugin {
  // esbuild derives its local names from the input filename. Both targets must see the same logical filename.
  const originals = new Map<string, string>()
  return {
    name: 'ainess-rsc-styles',
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, async args => {
        if (args.pluginData === defaultModuleResolution ||
          (args.namespace !== 'file' && args.namespace !== localCss)) return
        const asset = args.kind === 'url-token'
        const cssUrl = asset || args.kind === 'import-rule'
        if (cssUrl && /^(?:[/#?]|[a-z][a-z\d+.-]*:)/i.test(args.path)) {
          return { path: args.path, external: true }
        }
        const url = cssUrl ? localUrl(args.path) : undefined
        const resolved = await builder.resolve(url?.path ?? args.path, {
          kind: args.kind, resolveDir: args.resolveDir, namespace: 'file',
          importer: originals.get(args.importer) ?? args.importer, with: args.with, pluginData: defaultModuleResolution,
        })
        if (url) resolved.suffix = url.suffix
        if (resolved.errors.length || resolved.external || resolved.namespace !== 'file') return resolved
        if (asset) return { ...resolved, namespace: cssAsset }
        if (!resolved.path.endsWith('.module.css')) return resolved
        const file = relative(root, resolved.path).split(sep).join('/')
        const id = createHash('sha256').update(JSON.stringify([moduleId, buildId, file])).digest('hex')
        const path = `rsc_${id}.module.css`
        originals.set(path, resolved.path)
        return { ...resolved, namespace: localCss, path }
      })
      builder.onLoad({ filter: /.*/, namespace: localCss }, async ({ path }) => {
        const original = originals.get(path)!
        return { contents: await readFile(original, { signal }), resolveDir: dirname(original), loader: 'local-css' }
      })
      builder.onLoad({ filter: /.*/, namespace: cssAsset }, async ({ path }) => {
        return { contents: await readFile(path, { signal }), loader: 'file' }
      })
    },
  }
}
