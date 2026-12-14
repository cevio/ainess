import { createHash } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { RSC_FLIGHT_RUNTIME, assertRscCompatibility, isRscIdentifier } from '@ainess/rsc/manifest'
import { isAbortFromSignal } from '@ainess/runtime/abort'
import type { BuildOptions, Metafile, Plugin } from 'esbuild'
import { buildWithSignal } from './esbuild.js'
import { reachableOutputs } from './output-graph.js'
import { nodeExternalRequires } from './node-esm.js'
import { bundleBrowser, clientOwners, type ClientOwners } from './production.js'
import { publishRscArtifact } from './publish.js'
import { createSources } from './sources.js'
import { rscStyles } from './styles.js'

export interface RscModuleEntry {
  readonly source: string
  readonly exportName?: string
}

export interface BuildRscModuleOptions {
  readonly root?: string
  readonly outputDir: string
  readonly moduleId: string
  readonly buildId: string
  readonly entries: Readonly<Record<string, RscModuleEntry>>
  readonly browserSharedModules?: readonly string[]
  readonly retainSsrCssAssets?: boolean
  readonly signal?: AbortSignal
}

const sharedReact = ['react', 'react-dom', 'react-server-dom-webpack']
const serverExternal = [...sharedReact, '@ainess/rsc', '@deepseek-ai/cordis']
const serverEntryFile = '<ainess-rsc-entry>'

function fromRoot(root: string, path: string): string {
  return relative(root, path).split(sep).join('/')
}

function serverEntry(root: string, entries: readonly [string, RscModuleEntry][]): string {
  const imports = entries.map(([, entry], index) => {
    const name = JSON.stringify(entry.exportName ?? 'default')
    const source = JSON.stringify(resolve(root, entry.source))
    return `import { ${name} as entry${index} } from ${source}`
  })
  const record = entries.map(([entry], index) => `${JSON.stringify(entry)}: entry${index}`)
  return `${imports.join('\n')}
    import { createElement } from 'react'
    import { renderRscFlight } from '@ainess/rsc/flight/server'
    const entries = { ${record.join(', ')} }
    for (const [name, component] of Object.entries(entries)) {
      if (typeof component !== 'function' || component.$$typeof === Symbol.for('react.client.reference')
        || component.$$typeof === Symbol.for('react.server.reference')) {
        throw new TypeError('RSC entry ' + name + ' must export a server component function')
      }
    }
    export function render({ target, input, context, identifierPrefix, signal }) {
      const model = createElement(entries[target.entryId], { input })
      return renderRscFlight(model, {
        moduleId: target.moduleId, buildId: target.buildId, context, identifierPrefix, signal,
      })
    }
  `
}

type BuildIdentity = Pick<BuildRscModuleOptions, 'moduleId' | 'buildId'>

interface ServerFunction {
  readonly file: string
  readonly name: string
  readonly id: string
}

function serverFunctionProxy(
  implementation: string, { moduleId, buildId }: BuildIdentity, functions: readonly ServerFunction[],
): string {
  const imports = functions.map(({ name }, index) => `${JSON.stringify(name)} as implementation${index}`)
  const exports = functions.map(({ name, id }, index) => {
    const target = JSON.stringify({ moduleId, buildId, functionId: id })
    return `const reference${index} = registerRscServerReference(
      (...args) => implementation${index}(...args), ${target},
    )
      export { reference${index} as ${JSON.stringify(name)} }`
  })
  return `import { ${imports.join(', ')} } from ${JSON.stringify(implementation)}
    import { registerRscServerReference } from '@ainess/rsc/flight/server'
    ${exports.join('\n')}`
}

function serverFunctionEntry({ moduleId, buildId }: BuildIdentity, functions: readonly ServerFunction[]): string {
  if (!functions.length) return ''
  const imports = functions.map(({ file, name }, index) =>
    `import { ${JSON.stringify(name)} as serverFunction${index} } from ${JSON.stringify(file)}`)
  const implementations = functions.map(({ id }, index) => `[${JSON.stringify(id)}, serverFunction${index}]`)
  return `${imports.join('\n')}
    import { createRscFlightFunctionInvoker } from '@ainess/rsc/flight/server'
    const functions = new Map([ ${implementations.join(', ')} ])
    export const functionIds = Object.freeze([...functions.keys()])
    export const { invoke } = createRscFlightFunctionInvoker({
      manifest: { moduleId: ${JSON.stringify(moduleId)}, buildId: ${JSON.stringify(buildId)}, functions: functionIds },
      functions,
    })
  `
}

interface ClientEntry {
  readonly file: string
  readonly id: string
}

function clientProxy(id: string, names: readonly string[]): string {
  return `import { registerClientReference } from '@ainess/rsc/flight/server'\n` + names.map((name, index) =>
    `const value${index} = registerClientReference(() => { throw new Error('Unexpected server invocation of client reference') }, ${JSON.stringify(id)}, ${JSON.stringify(name)})
    export { value${index} as ${JSON.stringify(name)} }`).join('\n')
}

function clientOutputs(root: string, dir: string, result: Metafile, entries: readonly ClientEntry[]) {
  const files = new Map(entries.map((entry) => [entry.file, entry]))
  const outputs = Object.entries(result.outputs).flatMap(([file, output]) => {
    const entry = output.entryPoint && files.get(resolve(root, output.entryPoint))
    return entry ? [{
      entry, file: fromRoot(dir, resolve(root, file)), names: output.exports, cssBundle: output.cssBundle,
    }] : []
  })
  if (outputs.length !== entries.length) throw new Error('RSC client build is missing an entry output')
  return outputs
}

function omitSsrCssOutputs(outputs: Metafile['outputs']): Set<string> {
  const cssRoots = Object.values(outputs).flatMap(({ cssBundle }) => cssBundle ? [cssBundle] : [])
  if (!cssRoots.length) return new Set()
  const scripts = reachableOutputs(outputs, Object.entries(outputs).flatMap(([path, output]) =>
    output.entryPoint && path.endsWith('.mjs') ? [path] : []))
  const css = reachableOutputs(outputs, cssRoots)
  return new Set([...css].filter(path => !scripts.has(path)))
}

async function compileClients(
  root: string,
  staging: string,
  target: 'ssr' | 'browser',
  entries: readonly ClientEntry[],
  plugins: Plugin[],
  nodeEnv: string,
  { browserSharedModules, retainSsrCssAssets, signal }: Pick<BuildRscModuleOptions,
    'browserSharedModules' | 'retainSsrCssAssets' | 'signal'>,
  owners?: ClientOwners,
) {
  const dir = join(staging, target)
  const extension = target === 'browser' ? '.js' : '.mjs'
  const index = 'index' + extension
  const platform = target === 'ssr' ? 'node' : 'browser'
  const browserExternal = browserSharedModules === undefined ? sharedReact : []
  const pruneSsrCss = target === 'ssr' && !retainSsrCssAssets
  const result = await buildWithSignal({
    absWorkingDir: root,
    entryPoints: entries.map(({ file, id }) => ({ in: file, out: id })),
    outdir: dir,
    assetNames: 'assets/[hash]',
    outExtension: { '.js': extension },
    bundle: true,
    splitting: true,
    format: 'esm',
    platform,
    target: platform === 'node' ? 'node22' : 'es2023',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': JSON.stringify(nodeEnv) },
    // Keep local CSS identifiers identical to SSR. Minify JS identifiers only after extracting styles.
    minifySyntax: !!owners,
    minifyWhitespace: !!owners,
    write: !pruneSsrCss && !owners,
    metafile: true,
    external: platform === 'node' ? serverExternal : browserExternal,
    plugins: platform === 'node' ? [nodeExternalRequires(), ...plugins] : plugins,
  }, signal)
  const outputs = clientOutputs(root, dir, result.metafile, entries)
  const excluded = pruneSsrCss ? omitSsrCssOutputs(result.metafile.outputs) : new Set<string>()
  if (result.outputFiles) {
    const files = owners
      ? await bundleBrowser(dir, outputs, owners, result.outputFiles, result.metafile.outputs, signal)
      : result.outputFiles.filter(file => !excluded.has(fromRoot(root, file.path)))
    for (const file of files) {
      await mkdir(dirname(file.path), { recursive: true })
      await writeFile(file.path, file.contents, { signal })
    }
    if (owners) return { entry: 'browser/' + index, outputs, files: files.map(file => fromRoot(staging, file.path)) }
  }
  const loader = outputs.map(({ entry, file }) => `${JSON.stringify(entry.id)}: () => import(${JSON.stringify(`./${file}`)})`)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, index), `export const clientModules = {${loader.join(',\n')}}\n`)
  return {
    entry: `${target}/${index}`,
    outputs,
    files: [
      ...Object.keys(result.metafile.outputs).filter(path => !excluded.has(path))
        .map(path => fromRoot(staging, resolve(root, path))),
      `${target}/${index}`,
    ],
  }
}

export async function buildRscModule(options: BuildRscModuleOptions) {
  const nodeEnv = process.env.NODE_ENV ?? 'development'
  const sourceRoot = resolve(options.root ?? process.cwd())
  const entries = Object.entries(options.entries)
  if (!entries.length || entries.some(([entry]) => !isRscIdentifier(entry))) {
    throw new TypeError('Expected at least one valid RSC entry identifier')
  }
  options.signal?.throwIfAborted()
  const root = await realpath(sourceRoot)
  const require = createRequire(join(root, 'package.json'))
  assertRscCompatibility({
    format: RSC_FLIGHT_RUNTIME.format,
    react: require('react/package.json').version,
    reactDom: require('react-dom/package.json').version,
    flight: require('react-server-dom-webpack/package.json').version,
  }, RSC_FLIGHT_RUNTIME)

  const sources = createSources(options.signal, options.browserSharedModules)
  const nodeRequires = nodeExternalRequires()
  return publishRscArtifact({
    ...options,
    outputDir: resolve(sourceRoot, options.outputDir),
    entries: entries.map(([entry]) => entry),
    runtime: RSC_FLIGHT_RUNTIME,
  }, async (staging) => {
    const server = 'server.mjs'
    const source = serverEntry(sourceRoot, entries)
    const stdin = { contents: source, loader: 'js', resolveDir: root, sourcefile: serverEntryFile } as const
    const base: BuildOptions = {
      absWorkingDir: root,
      stdin,
      outfile: join(staging, server),
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      jsx: 'automatic',
      conditions: ['react-server'],
      external: serverExternal,
    }
    const clients = new Map<string, ClientEntry>()
    const serverFunctions = new Map<string, readonly ServerFunction[]>()
    function replaceServerFunction(file: string, names: readonly string[], implementation: string): string {
      let functions = serverFunctions.get(file)
      if (functions === undefined) {
        const path = fromRoot(root, file)
        functions = names.map((name) => ({
          file, name, id: createHash('sha256').update(path).update('\0').update(name).digest('hex'),
        }))
        serverFunctions.set(file, functions)
      }
      return serverFunctionProxy(implementation, options, functions)
    }

    const initial = await buildWithSignal({
      ...base,
      write: false,
      metafile: true,
      plugins: [nodeRequires, sources({
        client(file) {
          const ref = createHash('sha256').update(fromRoot(root, file)).digest('hex').slice(0, 32)
          clients.set(file, { file, id: ref })
          // Discovery only needs the import edge. Link against the actual exports in the final server build.
          return { contents: '', loader: 'copy' }
        },
        serverFunction: replaceServerFunction,
      })],
    }, options.signal)
    const entryPoint = Object.values(initial.metafile.outputs).find(output => output.entryPoint)?.entryPoint
    const imports = entryPoint && initial.metafile.inputs[entryPoint]?.imports
    if (!imports) throw new Error('RSC server build is missing its entry metadata')
    const renderPaths = new Map(imports.map(({ original, path }) => [original, resolve(root, path)]))
    for (const [entry, { source }] of entries) {
      const path = renderPaths.get(resolve(sourceRoot, source))
      if (path && (clients.has(path) || serverFunctions.has(path))) {
        throw new TypeError(`RSC entry ${entry} must export a server component function`)
      }
    }
    const functions = [...serverFunctions.values()].flat().sort((a, b) => a.id.localeCompare(b.id))
    const functionIds = functions.length ? functions.map(({ id }) => id) : undefined
    if (clients.size === 0 && functions.length === 0) {
      await Promise.all(initial.outputFiles.map((file) => writeFile(file.path, file.contents)))
      return { targets: { server }, publicFiles: [], styles: [] }
    }

    const final = {
      ...base,
      stdin: { ...stdin, contents: `${source}\n${serverFunctionEntry(options, functions)}` },
    }
    if (clients.size === 0) {
      await buildWithSignal({ ...final, plugins: [nodeRequires, sources({
        client(file) { throw new Error(`Unexpected RSC client boundary after discovery: ${file}`) },
        serverFunction: replaceServerFunction,
      })] }, options.signal)
      return { targets: { server }, publicFiles: [], styles: [], functions: functionIds }
    }

    const refs = [...clients.values()].sort((left, right) => left.id.localeCompare(right.id))
    const clientPlugins = [sources(), rscStyles(root, options.moduleId, options.buildId, options.signal)]
    const owners = nodeEnv === 'production' ? clientOwners(root, initial.metafile.inputs, imports) : undefined
    const [ssrBuild, browserBuild] = await Promise.allSettled([
      compileClients(root, staging, 'ssr', refs, clientPlugins, nodeEnv, options),
      compileClients(root, staging, 'browser', refs, clientPlugins, nodeEnv, options, owners),
    ])
    if (ssrBuild.status === 'rejected' && browserBuild.status === 'rejected') {
      const signal = options.signal
      if (signal && isAbortFromSignal(ssrBuild.reason, signal) && isAbortFromSignal(browserBuild.reason, signal)) {
        throw signal.reason
      }
      throw new AggregateError([ssrBuild.reason, browserBuild.reason], 'RSC SSR and browser builds failed')
    }
    if (ssrBuild.status === 'rejected') throw ssrBuild.reason
    if (browserBuild.status === 'rejected') throw browserBuild.reason
    const ssr = ssrBuild.value
    const browser = browserBuild.value
    // Keep browser .js importable by Node tools regardless of the deploying project's package type.
    await writeFile(join(staging, 'browser/package.json'), '{"type":"module"}\n', { signal: options.signal })
    const ssrNames = new Map(ssr.outputs.map(({ entry, names }) => [entry.id, new Set(names)]))
    const proxies = new Map(browser.outputs.map(({ entry, names }) => {
      const serverNames = ssrNames.get(entry.id)
      if (serverNames?.size !== names.length || names.some((name) => !serverNames.has(name))) {
        throw new Error(`RSC client module has different browser and SSR exports: ${entry.file}`)
      }
      return [entry.file, clientProxy(entry.id, names)]
    }))
    await buildWithSignal({ ...final, plugins: [nodeRequires, sources({
      client(path) {
        const proxy = proxies.get(path)
        if (proxy === undefined) throw new Error(`RSC client boundary was not found during discovery: ${path}`)
        return { contents: proxy, loader: 'js' }
      },
      serverFunction: replaceServerFunction,
    })] }, options.signal)
    return {
      targets: { server, ssr: ssr.entry, browser: browser.entry },
      publicFiles: browser.files,
      styles: [...new Set(browser.outputs.flatMap(({ cssBundle }) =>
        cssBundle ? [fromRoot(staging, resolve(root, cssBundle))] : []))],
      functions: functionIds,
    }
  })
}
