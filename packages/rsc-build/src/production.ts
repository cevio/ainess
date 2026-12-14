import { basename, dirname, join, resolve } from 'node:path'
import type { Metafile, OutputFile } from 'esbuild'
import { parseSync, Visitor } from 'oxc-parser'
import { buildWithSignal } from './esbuild.js'
import { reachableOutputs } from './output-graph.js'
import { isPageRuntime, PageRuntimes, runtimeBindings } from './page-runtimes.js'

interface ClientOutput {
  readonly entry: { readonly file: string; readonly id: string }
  readonly file: string
  readonly names: readonly string[]
}

type ServerInputs = Metafile['inputs']
export type ClientOwners = ReadonlyMap<string, ReadonlySet<string> | null>

// Keep each static route and each lazy server subtree separate. Two different
// pages importing the same client name it explicitly. A shared server file,
// however, may expose different clients via different exports.
export function clientOwners(
  root: string, inputs: ServerInputs, imports: ServerInputs[string]['imports'],
): ClientOwners {
  const owners = new Map<string, Set<string> | null>()
  const visited = new Set<string>()
  for (const page of imports) {
    if (page.external) continue
    const roots = new Set([page.path])
    for (const owner of roots) {
      const reachable = new Set([owner])
      for (const path of reachable) {
        const ambiguous = visited.has(path)
        visited.add(path)
        for (const edge of inputs[path].imports) {
          if (edge.external) continue
          const dynamic = edge.kind === 'dynamic-import'
          if (dynamic) roots.add(edge.path)
          else reachable.add(edge.path)
          const source = resolve(root, edge.path)
          if (ambiguous) owners.set(source, null)
          else {
            if (!owners.has(source)) owners.set(source, new Set())
            owners.get(source)?.add(dynamic ? edge.path : owner)
          }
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
            init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression' ||
            // CSS Modules emit plain string maps. Computed keys or spreads can run code.
            (init.type === 'ObjectExpression' && init.properties.every(property =>
              property.type === 'Property' && !property.computed && property.value.type === 'Literal'))))
      default: return false
    }
  })
  let async = false
  if (text.includes('await')) {
    let depth = 0
    function enter() { depth++ }
    function leave() { depth-- }
    new Visitor({
      FunctionDeclaration: enter, 'FunctionDeclaration:exit': leave,
      FunctionExpression: enter, 'FunctionExpression:exit': leave,
      ArrowFunctionExpression: enter, 'ArrowFunctionExpression:exit': leave,
      AwaitExpression() { if (!depth) async = true },
      ForOfStatement(node) { if (!depth && node.await) async = true },
    }).visit(program)
  }
  const runtimes = module.staticImports.filter(edge => isPageRuntime(edge.moduleRequest.value))
  const required = runtimes.flatMap(edge => runtimeBindings(edge).map(name => [edge.moduleRequest.value, name]))
  // A remaining export * forwards names only the external runtime knows.
  const native = async || required.some(([, name]) => name === 'default') ||
    program.body.some(statement => statement.type === 'ExportAllDeclaration')
  const imports = module.staticImports.map(edge => edge.moduleRequest.value)
  return {
    pure, native, imports, usesRuntime: runtimes.length > 0,
    required: required.map(binding => JSON.stringify(binding)),
  }
}

function groupClients(
  outputs: readonly ClientOutput[], owners: ClientOwners, scripts: Map<string, string>, graph: Metafile['outputs'],
) {
  const metadata = new Map([...scripts].map(([path, text]) => [path, inspectScript(path, text)]))
  // Dynamic entries may just forward to a shared implementation. Protect the entire
  // static dependency chain, including chunks that have no initialization effects.
  const dynamic = Object.values(graph).flatMap(output => output.imports.flatMap(edge =>
    !edge.external && edge.kind === 'dynamic-import' ? [edge.path] : []))
  const lazy = new Set(Array.from(reachableOutputs(graph, dynamic, 'static'), path => './' + basename(path)))
  const groups = new Map<string, ClientOutput[]>()
  for (const output of outputs) {
    // A shared ESM entry also shares link failures. Merge only references with
    // the same required exports as well as the same ordered initializers.
    const effects: string[] = []
    const required = new Set<string>()
    const visited = new Set<string>()
    function visit(path: string) {
      if (visited.has(path)) return
      visited.add(path)
      const script = metadata.get(path)
      if (!script?.pure || lazy.has(path)) effects.push(path)
      else {
        for (const binding of script.required) required.add(binding)
        script.imports.forEach(visit)
      }
    }
    visit('./' + output.file)
    const owner = owners.get(output.entry.file)
    const key = owner?.size === 1 ? JSON.stringify([...owner, effects, [...required].sort()]) : output.file
    const group = groups.get(key) ?? []
    group.push(output)
    groups.set(key, group)
  }
  const clients = [...groups.values()]
  return { groups: clients, boundaries: pageBoundaries(clients, owners, metadata, lazy) }
}

// A detail may import the same state as its parent. Clients with the same
// static overlap may coalesce without bringing in any new lazy dependency.
function pageBoundaries(
  clients: ClientOutput[][], owners: ClientOwners,
  metadata: ReadonlyMap<string, ReturnType<typeof inspectScript>>, lazy: ReadonlySet<string>,
) {
  const boundaries = new Map<number, string>()
  const native = new Set<number>()
  const consumers = new Map<string, number[]>()
  const runtimeFiles = clients.map((group, i) => {
    // A direct import() can run before the Flight loader prepares the entry.
    if (!owners.get(group[0].entry.file) || group.some(client => lazy.has('./' + client.file))) native.add(i)
    const paths = new Set(group.map(client => './' + client.file))
    const shared: string[] = []
    const files: string[] = []
    for (const path of paths) {
      const script = metadata.get(path)
      if (!script || script.native) native.add(i)
      if (!script) continue
      if (lazy.has(path)) shared.push(path)
      if (script.usesRuntime) {
        if (lazy.has(path)) native.add(i)
        const refs = consumers.get(path) ?? []
        refs.push(i)
        consumers.set(path, refs)
        files.push(path)
      }
      for (const dep of script.imports) if (!isPageRuntime(dep)) paths.add(dep)
    }
    boundaries.set(i, JSON.stringify(shared.sort()))
    return files
  })
  // A shared file can have only one evaluation strategy. Propagate native
  // use across its consumers without disqualifying unrelated page groups.
  for (const i of native) {
    boundaries.delete(i)
    for (const path of runtimeFiles[i]) {
      for (const ref of consumers.get(path) ?? []) native.add(ref)
      consumers.delete(path)
    }
  }
  return boundaries
}

// Preserve live getters and prevent one consumer from changing a later import.
// The index is already loaded, so sharing the helper costs no extra request.
const namespaceHelper = `function namespace(exports) {
  Object.setPrototypeOf(exports, null)
  Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
  return Object.freeze(exports)
}`

function groupModule(group: readonly ClientOutput[], defer = false) {
  const imports = ['import { namespace } from "./index.js"']
  const modules = group.map(({ file, names }, index) => {
    const bindings = names.map((_, i) => `v${index}_${i}`)
    const specifiers = names.map((name, i) => `${JSON.stringify(name)} as ${bindings[i]}`)
    imports.push(`import { ${specifiers.join(',')} } from "./${file}"`)
    const getters = names.map((name, i) => `get ${JSON.stringify(name)}(){return ${bindings[i]}}`)
    return `namespace({ ${getters.join(',')} })`
  })
  const target = defer ? 'module.exports =' : 'export default'
  return `${imports.join('\n')}\n${target} Object.freeze([${modules.join(',')}])`
}

// Flight caches logical references. Share the physical import across them too,
// releasing a rejected promise so a subsequent load can try again.
const groupLoader = `function once(load) {
  let pending
  return () => pending ??= load().catch(error => { pending = undefined; throw error })
}
function group(bindings, load) {
  for (const [name, ...refs] of bindings) refs.forEach((id, i) => {
    clientModules[id] = () => load().then(module => name ? module[name]() : module.default)
      .then(values => values[i])
  })
}`

type Entry = { in: string; out: string }
type OutputGraph = Metafile['outputs']
type LinkedBrowser = Awaited<ReturnType<typeof link>>

interface BrowserPlan {
  readonly scripts: Map<string, string>
  readonly points: Entry[]
  readonly runtimeCode?: readonly string[]
}

// Native external imports are eager even inside an esbuild initializer.
// Walk the original imports in evaluation order. Only the initializers
// preceding a separately mapped runtime need an explicit call. The normal
// component initializer handles the rest.
function pageLoader(
  i: number, graph: OutputGraph, pureLeaves: ReadonlySet<string>, runtimes: PageRuntimes,
) {
  const visited = new Set<string>()
  const steps: string[] = []
  let end = 0
  function visit(path: string) {
    if (visited.has(path) || pureLeaves.has(path)) return
    visited.add(path)
    if (isPageRuntime(path)) {
      steps.push(path)
      end = steps.length
      return
    }
    for (const edge of graph[path].imports) {
      if (edge.kind === 'import-statement' && (!edge.external || isPageRuntime(edge.path))) visit(edge.path)
    }
    steps.push(path)
  }
  visit(`g${i}.js`)
  const load = `require("./n${i}.cjs")`
  if (!end) return `export const r${i} = () => ${load}`
  const prepare = steps.slice(0, end).map(path => runtimes.prepare(path, visited) ?? `require("./${path}")`)
  return `import * as index from "./index.js"
    export const r${i} = async () => {
      ${prepare.join('\n')}
      return ${load}
    }`
}

// A synthetic entry re-exports a loader for each client reachable from this
// page. esbuild can then split code by the set of pages that use it, instead
// of by every combination of component imports. The literal require is a
// build-time edge: esbuild emits synchronous, once-only ESM initializers.
function pageEntries(
  { groups, boundaries }: ReturnType<typeof groupClients>, pages: Map<string, number[]>, base: LinkedBrowser,
): BrowserPlan | undefined {
  const batches: number[][] = []
  for (const page of pages.values()) {
    const parts = new Map<string, number[]>()
    for (const i of page) {
      const key = boundaries.get(i)
      if (key === undefined) continue
      const part = parts.get(key) ?? []
      part.push(i)
      parts.set(key, part)
    }
    batches.push(...parts.values())
  }
  if (!batches.some(batch => batch.length > 1)) return
  const deferred = new Set(batches.flat())
  // esbuild wraps the dependency graph of require(), including lazy subtrees.
  // Native imports run before these initializers. Mixing the two in one
  // consumer could reverse its side effects, even on a different page.
  const graph = base.metafile.outputs
  const roots = [...deferred].map(i => `g${i}.js`)
  const wrapped = reachableOutputs(graph, roots)
  const eager = reachableOutputs(graph, roots, 'static')
  const native = reachableOutputs(graph, Object.keys(graph).filter(path => !eager.has(path)), 'static')
  const scripts = new Map<string, string>()
  const pureLeaves = new Set<string>()
  const runtimes = new PageRuntimes()
  for (const file of base.outputFiles) {
    const path = basename(file.path)
    scripts.set('./' + path, file.text)
    if (!graph[path].imports.length && inspectScript(path, file.text).pure) pureLeaves.add(path)
  }
  for (const [file, { imports }] of Object.entries(graph)) {
    const bridge = eager.has(file) && imports.some(edge =>
      edge.kind === 'import-statement' && isPageRuntime(edge.path))
    // A native consumer could reach a bridge before the index loads its runtime.
    if (bridge && (native.has(file) || !runtimes.rewrite(file, scripts))) return
    const deps = imports.filter(edge => edge.kind === 'import-statement' &&
      !(bridge && isPageRuntime(edge.path)) && edge.path !== './index.js')
    if (!deps.some(dep => !wrapped.has(dep.path))) continue
    for (const { path } of deps) {
      if (wrapped.has(path) && !pureLeaves.has(path)) return
    }
  }
  // Reuse the linked groups so splitting a second time cannot reorder the
  // initializers that the ordinary production build placed in each group.
  const points: Entry[] = []
  for (const [i, group] of groups.entries()) {
    const file = `g${i}.js`
    if (!deferred.has(i)) {
      points.push({ in: './' + file, out: 'g' + i })
      continue
    }
    const body = group.length === 1
      ? groupModule([{ ...group[0], file }], true)
      : `import bindings from "./${file}"; module.exports = bindings`
    scripts.set(`./n${i}.cjs`, body)
    scripts.set(`./l${i}.js`, pageLoader(i, graph, pureLeaves, runtimes))
  }
  for (const batch of batches) {
    const out = 'p' + points.length
    const path = './' + out + '.js'
    scripts.set(path, batch.map(i => `export {r${i}} from "./l${i}.js"`).join('\n'))
    points.push({ in: path, out })
  }
  return { scripts, points, runtimeCode: runtimes.index() }
}

function link(dir: string, scripts: Map<string, string>, entryPoints: Entry[], signal?: AbortSignal) {
  return buildWithSignal({
    absWorkingDir: dir, entryPoints, outdir: dir, chunkNames: 'c-[hash]',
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
}

// Grouping is only worthwhile if it removes requests after splitting. Count
// the final static closure once per page, and once across pages for a warm
// traversal. The weight is a build heuristic, not a measured HTTP overhead.
function cost(
  pages: Map<string, number[]>, roots: Map<number, string>, graph: OutputGraph,
  files: readonly { path: string; contents: Uint8Array }[],
) {
  const sizes = new Map(files.map(f => [basename(f.path), f.contents.length]))
  const all = new Set<string>()
  const counts = []
  let requests = 0
  let bytes = 0
  for (const page of pages.values()) {
    const paths = reachableOutputs(graph, page.map(i => roots.get(i)!), 'static')
    paths.add('index.js')
    const start = requests
    for (const path of paths) {
      const size = sizes.get(path)
      if (size === undefined) continue
      all.add(path)
      requests++
      bytes += size
    }
    counts.push(requests - start)
  }
  for (const path of all) bytes += sizes.get(path)!
  return { counts, requests, score: bytes + (requests + all.size) * 20_000 }
}

export async function bundleBrowser(
  dir: string, outputs: readonly ClientOutput[], owners: ClientOwners,
  files: readonly OutputFile[], firstPass: OutputGraph, signal?: AbortSignal,
) {
  const scripts = new Map<string, string>()
  const assets = []
  for (const file of files) {
    if (dirname(file.path) === dir && file.path.endsWith('.js')) scripts.set('./' + basename(file.path), file.text)
    else assets.push(file)
  }
  const clients = groupClients(outputs, owners, scripts, firstPass)
  const { groups } = clients
  const pages = new Map<string, number[]>()
  const entries = groups.map((group, i) => {
    for (const page of owners.get(group[0].entry.file) ?? [group[0].entry.id]) {
      const refs = pages.get(page) ?? []
      refs.push(i)
      pages.set(page, refs)
    }
    const out = 'g' + i
    if (group.length === 1) return { in: './' + group[0].file, out }
    const path = './' + out + '.js'
    scripts.set(path, groupModule(group))
    return { in: path, out }
  })

  // Styles, external module decisions and the exports checked against SSR
  // belong to the first compilation. Only relink browser scripts here.
  async function compile(plan: BrowserPlan, empty?: Set<string>) {
    const result = await link(dir, plan.scripts, plan.points, signal)
    const graph = result.metafile.outputs
    const { modules, source, roots, emptyEntries } = browserIndex(groups, result, plan.runtimeCode, empty)
    const index = await buildWithSignal({
      stdin: { contents: source },
      outfile: join(dir, 'index.js'), format: 'esm', target: 'es2023', minify: true, treeShaking: true, write: false,
    }, signal)
    const files = [...modules, ...index.outputFiles]
    return { result, files, emptyEntries, ...cost(pages, roots, graph, files) }
  }
  const base = await compile({ scripts, points: entries })
  // Avoid the initializer runtime for an already compact index + two files.
  const plan = base.counts.some(n => n > 3) && pageEntries(clients, pages, base.result)
  if (plan) {
    const candidate = await compile(plan, base.emptyEntries)
    if (candidate.requests < base.requests && candidate.score < base.score &&
        candidate.counts.every((n, i) => n <= base.counts[i])) return [...assets, ...candidate.files]
  }
  return [...assets, ...base.files]
}

// Resolve esbuild's re-exports back to the implementation. Visiting a shared
// component must not pull in a page that happens to re-export its loader.
function pageBindings(files: OutputFile[]) {
  const bindings = new Map<number, { path: string; name: string }>()
  for (const file of files) {
    const path = basename(file.path)
    if (!path.startsWith('p')) continue
    for (const exp of parseSync(path, file.text).module.staticExports) {
      for (const { exportName, importName, moduleRequest } of exp.entries) {
        const name = exportName.name!
        bindings.set(Number(name.slice(1)), {
          path: moduleRequest ? moduleRequest.value.slice(2) : path, name: importName.name ?? name,
        })
      }
    }
  }
  return bindings
}

// Move empty modules and single-chunk re-exports into loaders in the already loaded
// index. A module with static consumers still needs its original ESM bindings.
function browserIndex(
  groups: ClientOutput[][], result: LinkedBrowser, runtimeCode: readonly string[] = [], previousEmpty?: Set<string>,
) {
  const files = result.outputFiles
  const graph = result.metafile.outputs
  const emptyEntries = new Set<string>()
  const statics = new Set<string>()
  const dynamics = new Set<string>()
  for (const output of Object.values(graph)) {
    for (const edge of output.imports) {
      if (edge.external) continue
      if (edge.kind === 'dynamic-import') dynamics.add(edge.path)
      else statics.add(edge.path)
    }
  }

  const bindings = pageBindings(files)
  const code = [namespaceHelper, groupLoader, 'export const clientModules = {}']
  // esbuild may emit its own tiny initialization runtime as a separate
  // dependency of every chunk. Only generated helpers have no source inputs.
  const runtime = files.find(file => {
    const output = graph[basename(file.path)]
    return !output.entryPoint && !output.imports.length && !Object.keys(output.inputs).length
  })
  const helper = runtime && basename(runtime.path)
  if (runtime) code.push(runtime.text)
  code.push(...runtimeCode)
  const loaders = new Map<string, string>()
  function loader(path: string) {
    let name = loaders.get(path)
    if (!name) {
      name = 'import' + loaders.size
      loaders.set(path, name)
      code.push(`const ${name}=once(()=>import("./${path}"))`)
    }
    return name
  }
  const redirects = new Map<string, string>()
  for (const file of files) {
    const path = basename(file.path)
    const { inputs, entryPoint } = graph[path]
    if (path.startsWith('p') || statics.has(path)) continue
    // A synchronous wrapper can make a previously empty CSS entry look
    // nonempty to the linker even though it only initializes an empty closure.
    const empty = entryPoint && previousEmpty?.has(entryPoint)
    if (!empty && Object.values(inputs).some(input => input.bytesInOutput)) continue
    const imports = empty ? [] : graph[path].imports
    if (imports.some(edge => edge.external || edge.kind !== 'import-statement')) continue
    const { module, comments } = parseSync(path, file.text)
    if (imports.length > 1) {
      // esbuild can repeat a helper import after the implementation. Bypass it
      // only when the first import already provides every binding and effect.
      const target = imports[0].path
      const loaded = reachableOutputs(graph, [target], 'static')
      if (imports.some(edge => !loaded.has(edge.path))) continue
      if (module.staticExports.some(exp => exp.entries.some(e => e.moduleRequest?.value !== './' + target))) continue
    }
    // Even a JS file containing only a stylesheet import can own a license.
    for (const { start, end } of comments) code.push(file.text.slice(start, end) + '\n')
    const id = redirects.size
    const name = 'load' + id
    const declaration = (dynamics.has(path) ? 'export ' : '') + 'const ' + name
    if (!imports.length) {
      if (entryPoint) emptyEntries.add('browser:./' + path)
      code.push(`const empty${id}=namespace({})`, `${declaration}=async()=>empty${id}`)
    } else {
      const getters = module.staticExports.flatMap(exp => exp.entries.map(({ exportName, importName }) => {
        const value = importName.kind === 'All' ? 'm' : `m[${JSON.stringify(importName.name)}]`
        return `get ${JSON.stringify(exportName.name)}(){return ${value}}`
      }))
      code.push(`let ref${id}`,
        `${declaration}=()=>${loader(imports[0].path)}().then(m=>ref${id}??=namespace({${getters.join(',')}}))`)
    }
    redirects.set(path, name)
  }

  const roots = new Map<number, string>()
  const chunks = new Map<string, string[][]>()
  groups.forEach((group, i) => {
    const binding = bindings.get(i)
    if (binding) {
      const { path, name } = binding
      roots.set(i, path)
      const entries = chunks.get(path) ?? []
      entries.push([name, ...group.map(output => output.entry.id)])
      chunks.set(path, entries)
      return
    }
    const path = `g${i}.js`
    roots.set(i, path)
    if (group.length === 1) {
      const loader = redirects.get(path) ?? `()=>import("./${path}")`
      code.push(`clientModules["${group[0].entry.id}"]=${loader}`)
    } else {
      chunks.set(path, [['', ...group.map(output => output.entry.id)]])
    }
  })
  if (chunks.size) code.push('export { namespace }')
  for (const [path, entries] of chunks) {
    code.push(`group(${JSON.stringify(entries)},${loader(path)})`)
  }

  const modules = []
  for (const file of files) {
    const path = basename(file.path)
    if (path === helper || redirects.has(path) || (path.startsWith('p') && !chunks.has(path))) continue
    const { imports } = graph[path]
    if (!imports.some(edge => !edge.external && (edge.path === helper || redirects.has(edge.path)))) {
      modules.push(file)
      continue
    }
    modules.push(redirectImports(file, redirects, helper))
  }
  return { modules, source: code.join(';\n'), roots, emptyEntries }
}

// Only rewrite literal module specifiers, never a matching URL in user text.
function redirectImports(file: OutputFile, redirects: ReadonlyMap<string, string>, helper?: string) {
  const changes: { start: number; end: number; value: string }[] = []
  let text = file.text
  const { module, program } = parseSync(file.path, text)
  for (const { moduleRequest } of module.staticImports) {
    if (helper && moduleRequest.value === './' + helper) {
      changes.push({ ...moduleRequest, value: '"./index.js"' })
    }
  }
  new Visitor({
    ImportExpression({ source, start, end }) {
      if (source.type !== 'Literal' || typeof source.value !== 'string' || !source.value.startsWith('./')) return
      const loader = redirects.get(source.value.slice(2))
      if (loader) changes.push({ start, end, value: `import("./index.js").then(m=>m.${loader}())` })
    },
  }).visit(program)
  for (const { start, end, value } of changes.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, start) + value + text.slice(end)
  }
  return { path: file.path, contents: Buffer.from(text) }
}
