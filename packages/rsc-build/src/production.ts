import { basename, dirname, join, resolve } from 'node:path'
import type { Metafile, OutputFile } from 'esbuild'
import { parseSync, Visitor } from 'oxc-parser'
import { buildWithSignal } from './esbuild.js'

interface ClientOutput {
  readonly entry: { readonly file: string; readonly id: string }
  readonly file: string
  readonly names: readonly string[]
}

type ServerInputs = Metafile['inputs']
export type ClientOwners = ReadonlyMap<string, string | null>

// Each server entry and each lazy server subtree starts a distinct set of static imports.
export function clientOwners(
  root: string, inputs: ServerInputs, imports: ServerInputs[string]['imports'],
): ClientOwners {
  const owners = new Map<string, string | null>()
  for (const page of imports) {
    if (page.external) continue
    // A shared lazy module can expose a different view to each page. Deduplicate
    // lazy roots within a page only, just as for shared static imports.
    const roots = new Set([page.path])
    for (const owner of roots) {
      const reachable = new Set([owner])
      for (const path of reachable) {
        const source = resolve(root, path)
        owners.set(source, owners.has(source) ? null : owner)
        for (const edge of inputs[path].imports) {
          if (edge.external) continue
          const targets = edge.kind === 'dynamic-import' ? roots : reachable
          targets.add(edge.path)
        }
      }
    }
  }
  return owners
}

// Only merge declarations whose evaluation cannot run application code. Calls, class
// initializers, top-level await and unknown statements keep their own import boundary.
function inspectScript(path: string, text: string) {
  const { program, module } = parseSync(path, text)
  const pure = program.body.every(statement => {
    switch (statement.type) {
      case 'ExpressionStatement': return !!statement.directive
      case 'ImportDeclaration':
      case 'FunctionDeclaration': return true
      case 'ExportNamedDeclaration': return !statement.declaration && !statement.source
      case 'VariableDeclaration':
        return statement.declarations.every(({ id, init }) =>
          id.type === 'Identifier' && (!init || init.type === 'Literal' ||
            init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression'))
      default: return false
    }
  })
  return { pure, imports: module.staticImports.map(edge => edge.moduleRequest.value) }
}

function staticScripts(graph: Metafile['outputs'], roots: string[]) {
  const paths = new Set(roots)
  for (const path of paths) {
    for (const edge of graph[path].imports) {
      if (!edge.external && edge.kind === 'import-statement') paths.add(edge.path)
    }
  }
  return paths
}

function groupClients(
  outputs: readonly ClientOutput[], owners: ClientOwners, scripts: Map<string, string>, graph: Metafile['outputs'],
) {
  const metadata = new Map([...scripts].map(([path, text]) => [path, inspectScript(path, text)]))
  // Dynamic entries may just forward to a shared implementation. Protect the entire
  // static dependency chain, including chunks that have no initialization effects.
  const dynamic = Object.values(graph).flatMap(output => output.imports.flatMap(edge =>
    !edge.external && edge.kind === 'dynamic-import' ? [edge.path] : []))
  const lazy = new Set(Array.from(staticScripts(graph, dynamic), path => './' + basename(path)))
  const groups = new Map<string, ClientOutput[]>()
  for (const output of outputs) {
    // Importing either member must initialize exactly the same dependencies, in the same order.
    const effects: string[] = []
    const visited = new Set<string>()
    function visit(path: string) {
      if (visited.has(path)) return
      visited.add(path)
      const script = metadata.get(path)
      if (!script?.pure || lazy.has(path)) effects.push(path)
      else script.imports.forEach(visit)
    }
    visit('./' + output.file)
    const owner = owners.get(output.entry.file)
    const key = owner ? JSON.stringify([owner, effects]) : output.file
    const group = groups.get(key) ?? []
    group.push(output)
    groups.set(key, group)
  }
  return [...groups.values()]
}

// Preserve live getters and prevent one consumer from changing a later import.
// Keep the helper local so adding another page never adds a shared helper request.
const namespaceHelper = `function namespace(exports) {
  Object.setPrototypeOf(exports, null)
  Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
  return Object.freeze(exports)
}`

function groupModule(group: readonly ClientOutput[]) {
  const imports: string[] = []
  const modules = group.map(({ file, names }, index) => {
    const bindings = names.map((_, i) => `v${index}_${i}`)
    const specifiers = names.map((name, i) => `${JSON.stringify(name)} as ${bindings[i]}`)
    imports.push(`import { ${specifiers.join(',')} } from "./${file}"`)
    const getters = names.map((name, i) => `get ${JSON.stringify(name)}(){return ${bindings[i]}}`)
    return `namespace({ ${getters.join(',')} })`
  })
  return `${imports.join('\n')}
    ${namespaceHelper}
    export default Object.freeze([${modules.join(',')}])`
}

// Flight caches logical references. Share the physical import across them too,
// releasing a rejected promise so a subsequent load can try again.
const groupLoader = `function group(ids, load) {
  let pending
  ids.forEach((id, i) => {
    clientModules[id] = () => {
      pending ??= load().catch(error => { pending = undefined; throw error })
      return pending.then(module => module.default[i])
    }
  })
}`

export async function bundleBrowser(
  dir: string, outputs: readonly ClientOutput[], owners: ClientOwners,
  files: readonly OutputFile[], firstPass: Metafile['outputs'], signal?: AbortSignal,
) {
  const scripts = new Map<string, string>()
  const assets = []
  for (const file of files) {
    if (dirname(file.path) === dir && file.path.endsWith('.mjs')) scripts.set('./' + basename(file.path), file.text)
    else assets.push(file)
  }
  const groups = groupClients(outputs, owners, scripts, firstPass)
  const entryPoints = groups.map((group, i) => {
    const out = 'g' + i
    if (group.length === 1) return { in: './' + group[0].file, out }
    const path = './' + out + '.mjs'
    scripts.set(path, groupModule(group))
    return { in: path, out }
  })

  // Re-link only emitted ESM. The original CSS bundles, assets, external module
  // decisions and the export names checked against SSR all belong to the first pass.
  const result = await buildWithSignal({
    absWorkingDir: dir, entryPoints, outdir: dir, chunkNames: 'c-[hash]', outExtension: { '.js': '.mjs' },
    bundle: true, splitting: true, format: 'esm', target: 'es2023', platform: 'browser',
    minify: true, write: false, metafile: true,
    plugins: [{
      name: 'ainess-rsc-browser',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path }) => scripts.has(path)
          ? { path, namespace: 'browser' } : { path, external: true })
        builder.onLoad({ filter: /.*/, namespace: 'browser' }, ({ path }) => ({ contents: scripts.get(path) }))
      },
    }],
  }, signal)
  const { modules, source } = browserIndex(groups, result.outputFiles, result.metafile.outputs)
  const index = await buildWithSignal({
    stdin: { contents: source },
    outfile: join(dir, 'index.mjs'), format: 'esm', target: 'es2023', minify: true, treeShaking: true, write: false,
  }, signal)
  return [...assets, ...modules, ...index.outputFiles]
}

// Move empty modules and single-chunk re-exports into loaders in the already loaded
// index. A module with static consumers still needs its original ESM bindings.
function browserIndex(groups: ClientOutput[][], files: OutputFile[], graph: Metafile['outputs']) {
  const statics = new Set<string>()
  const dynamics = new Set<string>()
  for (const output of Object.values(graph)) {
    for (const edge of output.imports) {
      if (edge.external) continue
      if (edge.kind === 'dynamic-import') dynamics.add(edge.path)
      else statics.add(edge.path)
    }
  }

  const code = [namespaceHelper, groupLoader, 'export const clientModules = {}']
  const redirects = new Map<string, string>()
  for (const file of files) {
    const path = basename(file.path)
    const { imports, inputs } = graph[path]
    if (statics.has(path) || Object.values(inputs).some(input => input.bytesInOutput)) continue
    if (imports.some(edge => edge.external || edge.kind !== 'import-statement')) continue
    const { module, comments } = parseSync(path, file.text)
    if (imports.length > 1) {
      // esbuild can repeat a helper import after the implementation. Bypass it
      // only when the first import already provides every binding and effect.
      const target = imports[0].path
      const loaded = staticScripts(graph, [target])
      if (imports.some(edge => !loaded.has(edge.path))) continue
      if (module.staticExports.some(exp => exp.entries.some(e => e.moduleRequest?.value !== './' + target))) continue
    }
    // Even a JS file containing only a stylesheet import can own a license.
    for (const { start, end } of comments) code.push(file.text.slice(start, end) + '\n')
    const id = redirects.size
    const name = 'load' + id
    const declaration = (dynamics.has(path) ? 'export ' : '') + 'const ' + name
    if (!imports.length) {
      code.push(`const empty${id}=namespace({})`, `${declaration}=async()=>empty${id}`)
    } else {
      const getters = module.staticExports.flatMap(exp => exp.entries.map(({ exportName, importName }) => {
        const value = importName.kind === 'All' ? 'm' : `m[${JSON.stringify(importName.name)}]`
        return `get ${JSON.stringify(exportName.name)}(){return ${value}}`
      }))
      code.push(`let ref${id}`,
        `${declaration}=()=>import("./${imports[0].path}").then(m=>ref${id}??=namespace({${getters.join(',')}}))`)
    }
    redirects.set(path, name)
  }

  groups.forEach((group, i) => {
    const path = `g${i}.mjs`
    if (group.length === 1) {
      const loader = redirects.get(path) ?? `()=>import("./${path}")`
      code.push(`clientModules["${group[0].entry.id}"]=${loader}`)
    } else {
      const ids = JSON.stringify(group.map(output => output.entry.id))
      code.push(`group(${ids},()=>import("./${path}"))`)
    }
  })

  const modules = []
  for (const file of files) {
    const path = basename(file.path)
    if (redirects.has(path)) continue
    const { imports } = graph[path]
    if (!imports.some(edge => !edge.external && redirects.has(edge.path))) {
      modules.push(file)
      continue
    }
    modules.push(redirectImports(file, redirects))
  }
  return { modules, source: code.join(';\n') }
}

// Only rewrite literal import expressions, never a matching URL in user text.
function redirectImports(file: OutputFile, redirects: ReadonlyMap<string, string>) {
  const changes: { start: number; end: number; loader: string }[] = []
  let text = file.text
  new Visitor({
    ImportExpression({ source, start, end }) {
      if (source.type !== 'Literal' || typeof source.value !== 'string' || !source.value.startsWith('./')) return
      const loader = redirects.get(source.value.slice(2))
      if (loader) changes.push({ start, end, loader })
    },
  }).visit(parseSync(file.path, text).program)
  for (const { start, end, loader } of changes.reverse()) {
    text = text.slice(0, start) + `import("./index.mjs").then(m=>m.${loader}())` + text.slice(end)
  }
  return { path: file.path, contents: Buffer.from(text) }
}
