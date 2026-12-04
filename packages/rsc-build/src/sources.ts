import { readFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { dirname, extname } from 'node:path'
import type { Loader, Plugin, PluginBuild } from 'esbuild'
import { parseSync, Visitor, type ExpressionStatement, type Node, type Program, type StaticExport } from 'oxc-parser'

const sourceFilter = /\.[cm]?[jt]sx?$/
const implementationNamespace = 'ainess-rsc-function-implementation'
const requireNamespace = 'ainess-rsc-external-require'
const nodeRequire = 'ainess-rsc:node-require'

function linkExternalModules(builder: PluginBuild, browserSharedModules?: ReadonlySet<string>): void {
  const node = builder.initialOptions.platform === 'node'
  const exact = builder.initialOptions.platform === 'browser' ? browserSharedModules : undefined
  const peers = builder.initialOptions.external ?? []
  const browserExports = exact
    ? "Object.hasOwn(peer, 'module.exports') ? peer['module.exports'] : peer"
    : 'peer.default ?? peer'
  builder.onResolve({ filter: /^[^./]/ }, ({ kind, path, namespace }) => {
    if (namespace === requireNamespace && path === nodeRequire) return { path, namespace }
    if (kind !== 'require-call' && !exact) return
    const external = exact ? exact.has(path) : peers.some(peer => path === peer || path.startsWith(peer + '/'))
    if (kind === 'require-call' && (external || (node && isBuiltin(path)))) {
      return { path, namespace: requireNamespace }
    }
    if (exact && external) return { path, external: true }
  })
  builder.onLoad({ filter: /.*/, namespace: requireNamespace }, ({ path }) => {
    if (path === nodeRequire) {
      return { contents: `import { createRequire } from 'node:module'; export default createRequire(import.meta.url)` }
    }
    const id = JSON.stringify(path)
    const contents = node
      ? `import load from '${nodeRequire}'; module.exports = load(${id})`
      : `import * as peer from ${id}; module.exports = ${browserExports}`
    return { contents, loader: 'js' }
  })
}

type Boundary =
  | { readonly kind: 'client' }
  | { readonly kind: 'function'; readonly names: readonly string[] }
  | { readonly kind: 'shared' }

interface SourceModule {
  readonly contents: string
  readonly loader: Loader
  readonly boundary: Boundary
}

interface SourceReplacements {
  readonly client: (path: string) => { contents: string; loader: 'copy' | 'js' }
  readonly serverFunction: (path: string, names: readonly string[], implementation: string) => string
}

function isAsyncFunction(node: Node | null): boolean {
  switch (node?.type) {
    case 'ParenthesizedExpression':
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
      return isAsyncFunction(node.expression)
    case 'ArrowFunctionExpression':
    case 'FunctionDeclaration':
    case 'FunctionExpression':
      return node.async && !node.generator
    default:
      return false
  }
}

function serverFunctionExports(path: string, program: Program, exports: readonly StaticExport[]): string[] {
  const asyncBindings = new Set<string>()
  let defaultIsAsync = false
  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
      ? statement.declaration
      : statement
    if (statement.type === 'ExportDefaultDeclaration') defaultIsAsync = isAsyncFunction(statement.declaration)
    if (declaration?.type === 'FunctionDeclaration' && declaration.id && isAsyncFunction(declaration)) {
      asyncBindings.add(declaration.id.name)
    }
    if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
      for (const { id, init } of declaration.declarations) {
        if (id.type === 'Identifier' && isAsyncFunction(init)) asyncBindings.add(id.name)
      }
    }
  }
  const names = new Set<string>()
  for (const declaration of exports) {
    for (const entry of declaration.entries) {
      if (entry.isType) continue
      if (entry.moduleRequest) throw new TypeError(`${path}: 'use server' modules cannot re-export values`)
      const name = entry.exportName.kind === 'Default' ? 'default' : entry.exportName.name
      const local = entry.localName.name
      const isAsync = local === null ? name === 'default' && defaultIsAsync : asyncBindings.has(local)
      if (name === null || !isAsync) {
        throw new TypeError(`${path}: 'use server' export ${JSON.stringify(name)} must be a local async function`)
      }
      names.add(name)
    }
  }
  if (!names.size) throw new TypeError(`${path}: 'use server' module must export an async function`)
  return [...names]
}

function inspectSource(path: string, contents: string): SourceModule {
  const { program, module, errors } = parseSync(path, contents)
  if (errors.length) throw new Error(`${path}: ${errors[0].message}`)
  const directiveStatements = new Set(program.body.filter((statement): statement is ExpressionStatement =>
    statement.type === 'ExpressionStatement' && typeof statement.directive === 'string'))
  const directives = new Set([...directiveStatements].map(({ directive }) => directive))
  const client = directives.has('use client')
  const server = directives.has('use server')
  if (client && server) throw new TypeError(`${path}: an RSC module cannot declare both 'use client' and 'use server'`)
  new Visitor({
    ExpressionStatement(statement) {
      if (statement.directive === 'use server' && !directiveStatements.has(statement)) {
        throw new TypeError(`${path}: inline 'use server' is unsupported; export from a 'use server' module`)
      }
    },
  }).visit(program)
  const extension = extname(path).slice(1).replace(/^[cm]/, '')
  const loader = extension === 'jsx' || extension === 'tsx' || extension === 'ts' ? extension : 'js'
  const boundary: Boundary = client ? { kind: 'client' } : server
    ? { kind: 'function', names: serverFunctionExports(path, program, module.staticExports) }
    : { kind: 'shared' }
  return { contents, loader, boundary }
}

export function createSources(signal?: AbortSignal, browserSharedModules?: readonly string[]) {
  const browserShared = browserSharedModules === undefined ? undefined : new Set(browserSharedModules)
  const sources = new Map<string, Promise<SourceModule>>()
  function read(path: string): Promise<SourceModule> {
    let current = sources.get(path)
    if (!current) {
      current = readFile(path, { encoding: 'utf8', signal }).then((contents) => inspectSource(path, contents))
      sources.set(path, current)
    }
    return current
  }
  return function sourcesPlugin(replacements?: SourceReplacements): Plugin {
    return {
      name: 'ainess-rsc-sources',
      setup(builder) {
        linkExternalModules(builder, browserShared)
        const implementations = new Set<string>()
        if (replacements) {
          builder.onResolve({ filter: /^ainess-rsc-function-implementation:/, namespace: 'file' }, (args) => {
            const implementation = `${implementationNamespace}:${args.importer}`
            if (args.path !== implementation || !implementations.has(args.importer)) {
              throw new Error('Unexpected import of private RSC function implementation')
            }
            return { path: args.importer, namespace: implementationNamespace }
          })
          builder.onLoad({ filter: sourceFilter, namespace: implementationNamespace }, async ({ path }) => {
            const { contents, loader } = await read(path)
            return { contents, loader, resolveDir: dirname(path) }
          })
        }
        builder.onLoad({ filter: sourceFilter, namespace: 'file' }, async ({ path }) => {
          const { contents, loader, boundary } = await read(path)
          const resolveDir = dirname(path)
          if (boundary.kind === 'client' && replacements) {
            return { ...replacements.client(path), resolveDir }
          }
          if (boundary.kind === 'function') {
            if (!replacements) {
              throw new TypeError(`${path}: cannot import 'use server' into a client graph; pass functions via props`)
            }
            implementations.add(path)
            return {
              contents: replacements.serverFunction(path, boundary.names, `${implementationNamespace}:${path}`),
              loader: 'js',
              resolveDir,
            }
          }
          return { contents, loader, resolveDir }
        })
      },
    }
  }
}
