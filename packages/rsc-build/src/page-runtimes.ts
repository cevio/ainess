import { parseSync, type StaticImport } from 'oxc-parser'

// The first compilation decides which modules are external. Only these exact
// specifiers can be deferred by the production page linker.
const runtimeNames = new Map([['react', 'react'], ['react/jsx-runtime', 'jsx'], ['react-dom', 'reactDom']])

export function isPageRuntime(path: string) {
  return runtimeNames.has(path)
}

// A namespace reads the whole module without requiring any particular export.
export function runtimeBindings({ entries }: StaticImport) {
  return entries.flatMap(({ importName }) => importName.kind === 'NamespaceObject' ? [] : [importName.name ?? 'default'])
}

// One record per candidate build. The page loaders and the index must agree
// even when a namespace import needs no intermediate module.
export class PageRuntimes {
  private readonly imports = new Map([...runtimeNames].map(([path, name]) =>
    [path, { name, bindings: new Map<string, string[]>() }]))

  rewrite(file: string, scripts: Map<string, string>) {
    const path = './' + file
    let text = scripts.get(path)!
    const { module } = parseSync(path, text)
    for (const statement of module.staticImports.reverse()) {
      const { start, end, moduleRequest, entries } = statement
      const runtime = this.imports.get(moduleRequest.value)
      if (!runtime) continue
      const { name, bindings } = runtime
      const required = bindings.get(file) ?? []
      bindings.set(file, required)
      if (entries.length === 1 && entries[0].importName.kind === 'NamespaceObject') {
        // CommonJS interop would wrap the native import() object and change .default.
        const local = entries[0].localName.value
        text = text.slice(0, start) + `import { ${name} as ${local} } from "./index.js";` + text.slice(end)
        continue
      }
      // Default and mixed default imports retain their native ESM boundary.
      const exports = runtimeBindings(statement)
      if (exports.includes('default')) return false
      required.push(...exports)
      scripts.set(`./${name}.cjs`, `import { ${name} } from "./index.js"; module.exports = ${name}`)
      text = text.slice(0, moduleRequest.start) + `"./${name}.cjs"` + text.slice(moduleRequest.end)
    }
    scripts.set(path, text)
    return true
  }

  prepare(path: string, visited: ReadonlySet<string>) {
    const runtime = this.imports.get(path)
    if (!runtime) return
    // Dynamic import has no native named-export check. Require only the
    // bindings used by this reference, even if another client shares the file.
    const required = new Set([...visited].flatMap(file => runtime.bindings.get(file) ?? []))
    return `await index.prepare_${runtime.name}(${JSON.stringify([...required])})`
  }

  index() {
    const code = [`function checkBindings(module, names) {
      for (const name of names) if (!(name in module)) throw new SyntaxError("Missing runtime export: " + name)
    }`]
    for (const [specifier, { name, bindings }] of this.imports) {
      if (!bindings.size) continue
      code.push(`export let ${name}
        const load_${name} = once(() => import("${specifier}"))
        export async function prepare_${name}(names) {
          ${name} = await load_${name}()
          checkBindings(${name}, names)
        }`)
    }
    return code
  }
}
