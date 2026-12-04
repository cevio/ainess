import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, extname, normalize, relative, sep } from 'node:path'
import { resolveHttpFileRoute } from '@ainess/http/controllers'
import { scanModules } from '@ainess/loader'
import type { RscModuleEntry } from '@ainess/rsc-build'
import { buildWithSignal } from '@ainess/rsc-build/esbuild'
import { nodeExternalRequires } from '@ainess/rsc-build/node-esm'
import type { Loader, Metafile, PluginBuild } from 'esbuild'
import { parseSync, Visitor, visitorKeys, type BindingPattern, type ImportDeclaration, type JSXElement,
  type Node, type ParamPattern, type Program, type Span } from 'oxc-parser'

type BuildIdentity = { readonly moduleId: string; readonly buildId: string }

interface PageImport {
  readonly source: string
  readonly name: string
}

interface SourceEdit extends Span {
  readonly value: string
}

interface PageCall {
  readonly jsx: JSXElement
  readonly argument: Span
  readonly component: PageImport
  readonly local: string
}

function formatLocation(file: string, text: string, offset: number): string {
  const lines = text.slice(0, offset).split(/\r\n|[\n\r\u2028\u2029]/)
  return `${file}:${lines.length}:${lines[lines.length - 1].length + 1}`
}

function parse(file: string, text: string): Program {
  const { program, errors } = parseSync(file, text, { preserveParens: true, sourceType: 'module' })
  const error = errors[0]
  if (error) throw new TypeError(`${formatLocation(file, text, error.labels[0]?.start ?? 0)}: ${error.message}`)
  return program
}

function imports(program: Program): ImportDeclaration[] {
  return program.body.filter((node): node is ImportDeclaration =>
    node.type === 'ImportDeclaration' && node.importKind !== 'type')
}

function applyEdits(text: string, edits: SourceEdit[]): string {
  let result = ''
  let offset = 0
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    result += text.slice(offset, edit.start) + edit.value
    offset = edit.end
  }
  return result + text.slice(offset)
}

function collectBindings(pattern: BindingPattern | ParamPattern | null, add: (name: string) => void): void {
  switch (pattern?.type) {
    case 'Identifier': add(pattern.name); break
    case 'AssignmentPattern': collectBindings(pattern.left, add); break
    case 'TSParameterProperty': collectBindings(pattern.parameter, add); break
    case 'RestElement': collectBindings(pattern.argument, add); break
    case 'ArrayPattern':
      for (const entry of pattern.elements) collectBindings(entry, add)
      break
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        collectBindings(property.type === 'RestElement' ? property.argument : property.value, add)
      }
      break
  }
}

function findImportShadows(program: Program, imports: ReadonlySet<string>) {
  const shadows = new Map<string, Span[]>()
  const scopes: { block: Span, var: Span }[] = [{ block: program, var: program }]
  const scope = () => scopes[scopes.length - 1]
  const enterBlock = (block: Span) => { scopes.push({ block, var: scope().var }) }
  const enterVarScope = (block: Span, varScope = block) => { scopes.push({ block, var: varScope }) }
  const exitScope = () => { scopes.pop() }
  function declare(pattern: BindingPattern | ParamPattern | null, range = scope().block) {
    collectBindings(pattern, name => {
      if (!imports.has(name)) return
      const list = shadows.get(name)
      if (list) list.push(range)
      else shadows.set(name, [range])
    })
  }
  function enterFunction(node: Span & { readonly params: ParamPattern[]; readonly body: Span | null }) {
    // Function parameters are in scope for their defaults. Body var declarations are not.
    enterVarScope(node, node.body ?? node)
    for (const parameter of node.params) declare(parameter)
  }
  new Visitor({
    BlockStatement: enterBlock,
    'BlockStatement:exit': exitScope,
    ForStatement: enterBlock,
    'ForStatement:exit': exitScope,
    ForInStatement: enterBlock,
    'ForInStatement:exit': exitScope,
    ForOfStatement: enterBlock,
    'ForOfStatement:exit': exitScope,
    SwitchStatement(node) { enterBlock({ start: node.discriminant.end, end: node.end }) },
    'SwitchStatement:exit': exitScope,
    CatchClause(node) {
      enterBlock(node)
      declare(node.param)
    },
    'CatchClause:exit': exitScope,
    VariableDeclaration(node) {
      if (node.declare) return
      const range = node.kind === 'var' ? scope().var : scope().block
      for (const { id } of node.declarations) declare(id, range)
    },
    FunctionDeclaration(node) {
      if (!node.declare) declare(node.id)
      enterFunction(node)
    },
    'FunctionDeclaration:exit': exitScope,
    FunctionExpression(node) {
      enterFunction(node)
      declare(node.id)
    },
    'FunctionExpression:exit': exitScope,
    ArrowFunctionExpression: enterFunction,
    'ArrowFunctionExpression:exit': exitScope,
    ClassDeclaration(node) { if (!node.declare) declare(node.id) },
    ClassExpression(node) {
      enterBlock(node)
      declare(node.id)
    },
    'ClassExpression:exit': exitScope,
    StaticBlock: enterVarScope,
    'StaticBlock:exit': exitScope,
    TSEnumDeclaration(node) { if (!node.declare) declare(node.id) },
    TSModuleDeclaration(node) { if (!node.declare && node.id.type === 'Identifier') declare(node.id) },
    TSModuleBlock: enterVarScope,
    'TSModuleBlock:exit': exitScope,
    TSImportEqualsDeclaration(node) { if (node.importKind !== 'type') declare(node.id) },
  }).visit(program)
  return (name: string, position: number) =>
    shadows.get(name)?.some(({ start, end }) => start <= position && position < end) ?? false
}

function withoutParens(node: Node | undefined): Node | undefined {
  while (node?.type === 'ParenthesizedExpression') node = node.expression
  return node
}

function isComponentName(name: string): boolean {
  // Match the JSX transform's distinction between an intrinsic tag and an identifier.
  return !/^[a-z]|-/.test(name)
}

function pageCalls(file: string, text: string): PageCall[] {
  const program = parse(file, text)
  const helpers = new Set<string>()
  const webNamespaces = new Set<string>()
  const pageNamespaces = new Map<string, string>()
  const pages = new Map<string, PageImport>()
  for (const declaration of imports(program)) {
    const source = declaration.source.value
    for (const specifier of declaration.specifiers) {
      if (specifier.type === 'ImportNamespaceSpecifier') {
        if (source === '@ainess/rsc-client') webNamespaces.add(specifier.local.name)
        else pageNamespaces.set(specifier.local.name, source)
        continue
      }
      if (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') continue
      const name = specifier.type === 'ImportDefaultSpecifier' ? 'default'
        : specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value
      if (source === '@ainess/rsc-client' && name === 'renderPage') helpers.add(specifier.local.name)
      else pages.set(specifier.local.name, { source, name })
    }
  }
  if (!helpers.size && !webNamespaces.size) return []

  const shadowed = findImportShadows(program, new Set([...helpers, ...webNamespaces, ...pageNamespaces.keys(), ...pages.keys()]))
  const calls: PageCall[] = []
  const pageRoots = new Set<JSXElement>()
  let insidePage = false
  function rejectNestedJsx(node: Span) {
    if (insidePage) {
      const location = formatLocation(file, text, node.start)
      throw new TypeError(`${location}: Nested JSX cannot be sent as page props; pass transport-compatible data`)
    }
  }
  new Visitor({
    CallExpression(node) {
      const callee = withoutParens(node.callee)
      const namespace = callee?.type === 'MemberExpression' ? withoutParens(callee.object) : undefined
      const helper = callee?.type === 'Identifier' && helpers.has(callee.name) ? callee.name
        : callee?.type === 'MemberExpression' && namespace?.type === 'Identifier' &&
          webNamespaces.has(namespace.name) && !callee.computed && callee.property.type === 'Identifier' &&
          callee.property.name === 'renderPage' ? namespace.name : undefined
      if (!helper || shadowed(helper, node.start)) return
      const fail = (message: string): never => {
        throw new TypeError(`${formatLocation(file, text, node.start)}: ${message}`)
      }
      if (insidePage) fail('A renderPage call cannot appear inside the props of another renderPage call')
      const argument = node.arguments[1]
      const jsx = withoutParens(argument)
      if (!argument || node.arguments.length !== 2 || node.arguments[0]?.type === 'SpreadElement' || jsx?.type !== 'JSXElement') {
        return fail('Expected renderPage(request, <ImportedPage />) with a static import')
      }
      const root = jsx.openingElement.name
      const local = root.type === 'JSXIdentifier' && isComponentName(root.name) ? root.name
        : root.type === 'JSXMemberExpression' && root.object.type === 'JSXIdentifier' ? root.object.name : undefined
      const source = local && root.type === 'JSXMemberExpression' ? pageNamespaces.get(local) : undefined
      const component = source && root.type === 'JSXMemberExpression' ? { source, name: root.property.name }
        : local && root.type === 'JSXIdentifier' ? pages.get(local) : undefined
      if (!component || !local || shadowed(local, root.start)) {
        return fail('The page root must refer to a static import of a local server component')
      }
      pageRoots.add(jsx)
      calls.push({ jsx, argument, component, local })
    },
    JSXElement(node) {
      rejectNestedJsx(node)
      if (pageRoots.has(node)) insidePage = true
    },
    'JSXElement:exit'(node) { if (pageRoots.has(node)) insidePage = false },
    JSXFragment: rejectNestedJsx,
  }).visit(program)
  return calls
}

function unusedPageImports(file: string, text: string, pageBindings: ReadonlySet<string>): string {
  const program = parse(file, text)
  const shadowed = findImportShadows(program, pageBindings)
  const live = new Set<string>()
  const declarations = imports(program)
  const nonReferences = new WeakSet<Node>()
  const erased = new WeakSet<Node>()
  let insideImport = false
  function markReference({ name, start }: { name: string, start: number }) {
    if (pageBindings.has(name) && !shadowed(name, start)) live.add(name)
  }
  function skipIdentifier(node: Node | null) {
    if (node?.type === 'Identifier' && pageBindings.has(node.name)) nonReferences.add(node)
  }
  function skipPropertyKey({ computed, key }: { computed: boolean, key: Node }) {
    if (!computed) skipIdentifier(key)
  }
  // Use the parser's child keys to ignore an erased TypeScript subtree without hiding surrounding value expressions.
  function skipType(node: Node | null | undefined) {
    if (!node || erased.has(node)) return
    erased.add(node)
    const fields = node as unknown as Record<string, Node | (Node | null)[] | null | undefined>
    for (const key of visitorKeys[node.type]) {
      const child = fields[key]
      if (Array.isArray(child)) child.forEach(skipType)
      else skipType(child)
    }
  }
  new Visitor({
    ImportDeclaration() { insideImport = true },
    'ImportDeclaration:exit'() { insideImport = false },
    ExportNamedDeclaration(node) {
      if (node.source || node.exportKind === 'type') {
        for (const { local } of node.specifiers) skipIdentifier(local)
      }
    },
    ExportAllDeclaration({ exported }) { skipIdentifier(exported) },
    ExportSpecifier({ exported, local, exportKind }) {
      skipIdentifier(exported)
      if (exportKind === 'type') skipIdentifier(local)
    },
    MemberExpression({ computed, property }) { if (!computed) skipIdentifier(property) },
    MetaProperty({ meta, property }) {
      skipIdentifier(meta)
      skipIdentifier(property)
    },
    Property(node) { if (!node.shorthand) skipPropertyKey(node) },
    PropertyDefinition(node) {
      if (node.declare) skipType(node)
      else skipPropertyKey(node)
    },
    MethodDefinition: skipPropertyKey,
    AccessorProperty: skipPropertyKey,
    BreakStatement({ label }) { skipIdentifier(label) },
    ContinueStatement({ label }) { skipIdentifier(label) },
    LabeledStatement({ label }) { skipIdentifier(label) },
    TSTypeAnnotation: skipType,
    TSTypeParameterDeclaration: skipType,
    TSTypeParameterInstantiation: skipType,
    TSTypeAliasDeclaration: skipType,
    TSInterfaceDeclaration: skipType,
    TSClassImplements: skipType,
    TSDeclareFunction: skipType,
    TSEmptyBodyFunctionExpression: skipType,
    TSIndexSignature: skipType,
    TSNamespaceExportDeclaration: skipType,
    TSAbstractPropertyDefinition: skipType,
    TSAbstractAccessorProperty: skipType,
    TSAbstractMethodDefinition: skipType,
    TSAsExpression({ typeAnnotation }) { skipType(typeAnnotation) },
    TSSatisfiesExpression({ typeAnnotation }) { skipType(typeAnnotation) },
    TSTypeAssertion({ typeAnnotation }) { skipType(typeAnnotation) },
    ClassDeclaration(node) { if (node.declare) skipType(node) },
    VariableDeclaration(node) { if (node.declare) skipType(node) },
    TSEnumDeclaration(node) { if (node.declare) skipType(node) },
    TSModuleDeclaration(node) { if (node.declare) skipType(node) },
    TSImportEqualsDeclaration(node) { if (node.importKind === 'type') skipType(node) },
    Identifier(node) { if (!insideImport && !nonReferences.has(node) && !erased.has(node)) markReference(node) },
    JSXOpeningElement({ name }) {
      if (name.type === 'JSXIdentifier' && isComponentName(name.name)) markReference(name)
    },
    JSXMemberExpression({ object }) { if (object.type === 'JSXIdentifier') markReference(object) },
  }).visit(program)
  const edits: SourceEdit[] = []
  for (const declaration of declarations) {
    const retained = declaration.specifiers.filter(({ local }) => !pageBindings.has(local.name) || live.has(local.name))
    if (retained.length === declaration.specifiers.length) continue
    const items = retained.filter(item => item.type !== 'ImportSpecifier').map(item => text.slice(item.start, item.end))
    const named = retained.filter(item => item.type === 'ImportSpecifier').map(item => text.slice(item.start, item.end))
    if (named.length) items.push(`{ ${named.join(', ')} }`)
    const value = items.length ? `import ${items.join(', ')} from ${text.slice(declaration.source.start, declaration.end)}` : ''
    edits.push({ ...declaration, value })
  }
  return applyEdits(text, edits)
}

function propsExpression(text: string, { jsx }: PageCall): string {
  // Let the standard JSX transform evaluate attributes and children, including spread order and entity decoding.
  // The temporary element is never rendered and the actual page module stays in the RSC graph.
  const names = [jsx.openingElement.name, jsx.closingElement?.name].filter(name => name !== undefined)
  const edits = names.map(name => ({ start: name.start - jsx.start, end: name.end - jsx.start, value: 'ainess-page' }))
  return `(${applyEdits(text.slice(jsx.start, jsx.end), edits)}).props`
}

async function resolvePage(
  builder: PluginBuild, root: string, file: string, text: string, page: PageCall,
  isServerPage: (path: string) => Promise<boolean>,
) {
  const resolved = await builder.resolve(page.component.source, {
    resolveDir: dirname(file), importer: file, namespace: 'file', kind: 'import-statement',
  })
  const location = formatLocation(file, text, page.jsx.start)
  if (resolved.errors.length || resolved.external || resolved.namespace !== 'file') {
    throw new TypeError(`${location}: Cannot resolve page import ${JSON.stringify(page.component.source)}`)
  }
  if (!await isServerPage(resolved.path)) {
    throw new TypeError(`${location}: The page root must be a server component`)
  }
  const key = relative(root, resolved.path).split(sep).join('/')
  const exportName = page.component.name
  const id = 'page-' + createHash('sha256').update(key).update('\0').update(exportName).digest('hex').slice(0, 32)
  return { id, source: resolved.path, exportName }
}

export async function compileControllers(
  root: string, directory: string, outdir: string, identity: BuildIdentity, signal?: AbortSignal,
): Promise<{ entries: ReadonlyMap<string, Required<RscModuleEntry>>; pages: { path: string; entryId: string }[] }> {
  const files = await scanModules({ directory, suffix: 'controller', extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts'] })
  if (!files.length) throw new TypeError('No HTTP Controller files were found')
  const entries = new Map<string, Required<RscModuleEntry>>()
  const plans = new Map(files.map(file => {
    const { path } = resolveHttpFileRoute(file.stem, { source: file.relativePath })
    return [file.absolutePath, { output: file.stem + '.controller', path }] as const
  }))
  if (new Set([...plans.values()].map(plan => plan.output)).size !== plans.size) {
    throw new TypeError('Multiple Controller source files produce the same output path')
  }
  const pageChecks = new Map<string, Promise<boolean>>()
  async function isServerPage(path: string): Promise<boolean> {
    signal?.throwIfAborted()
    let checking = pageChecks.get(path)
    if (!checking) {
      checking = readFile(path, { encoding: 'utf8', signal }).then(source => !parse(path, source).body.some(node =>
        node.type === 'ExpressionStatement' && (node.directive === 'use client' || node.directive === 'use server')))
      pageChecks.set(path, checking)
    }
    const result = await checking
    signal?.throwIfAborted()
    return result
  }
  const pagesByModule = new Map<string, Set<string>>()
  const { metafile } = await buildWithSignal({
    absWorkingDir: root, outdir, platform: 'node', format: 'esm', target: 'node22', jsx: 'automatic',
    bundle: true, splitting: true, packages: 'external', chunkNames: 'chunks/[name]-[hash]',
    metafile: true, absPaths: ['metafile'],
    entryPoints: [...plans].map(([file, plan]) => ({ in: file, out: plan.output })),
    plugins: [nodeExternalRequires(), {
      name: 'ainess-web-controllers',
      setup(builder) {
        builder.onLoad({ filter: /\.(?:[cm]?[jt]s|[jt]sx)$/, namespace: 'file' }, async args => {
          if (args.with.type !== undefined) return
          const { path, suffix } = args
          const text = await readFile(path, { encoding: 'utf8', signal })
          const loader = extname(path).slice(1).replace(/^[cm]/, '') as Loader
          const resolveDir = dirname(path)
          const calls = pageCalls(path, text)
          if (!calls.length) return { contents: text, loader, resolveDir }
          const pages = new Set<string>()
          const edits = await Promise.all(calls.map(async call => {
            const { id, source, exportName } = await resolvePage(builder, root, path, text, call, isServerPage)
            entries.set(id, { source, exportName })
            pages.add(id)
            const target = JSON.stringify({ ...identity, entryId: id })
            return { start: call.argument.start, end: call.argument.end, value: `${target}, ${propsExpression(text, call)}` }
          }))
          pagesByModule.set(normalize(path + suffix), pages)
          const contents = unusedPageImports(path, applyEdits(text, edits), new Set(calls.map(call => call.local)))
          return { contents, loader, resolveDir }
        })
      },
    }],
  }, signal)
  if (!entries.size) throw new TypeError('No Controller renderPage(request, <ImportedPage />) calls were found')
  const pages = projectPages(plans, metafile.outputs, pagesByModule)
  return { entries, pages }
}

function projectPages(
  plans: ReadonlyMap<string, { readonly path: string }>,
  outputs: Metafile['outputs'],
  pagesByModule: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const chunks = new Map(Object.entries(outputs).map(([path, record]) => [normalize(path), record]))
  const controllerChunks = new Map<string, string>()
  for (const [path, { entryPoint }] of chunks) {
    if (entryPoint && path.endsWith('.js')) controllerChunks.set(normalize(entryPoint), path)
  }
  const pagesByRoute = new Map<string, Set<string>>()
  for (const [entry, { path }] of plans) {
    let pages = pagesByRoute.get(path)
    if (!pages) pagesByRoute.set(path, pages = new Set())
    const source = normalize(entry)
    for (const id of pagesByModule.get(source) ?? []) pages.add(id)
    const entryChunk = controllerChunks.get(source)
    if (!entryChunk) continue
    // Output imports also describe the chunks produced from esbuild's glob-style dynamic imports.
    const reachable = new Set([entryChunk])
    for (const file of reachable) {
      const chunk = chunks.get(file)
      if (!chunk) continue
      for (const input of Object.keys(chunk.inputs)) {
        for (const id of pagesByModule.get(normalize(input)) ?? []) pages.add(id)
      }
      for (const dependency of chunk.imports) {
        if (!dependency.external) reachable.add(normalize(dependency.path))
      }
    }
  }
  return [...pagesByRoute].flatMap(([path, ids]) => [...ids].sort().map(entryId => ({ path, entryId })))
}
