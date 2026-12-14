import { copyFile, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { resolveModuleDirectory } from '@ainess/loader'
import { buildRscModule } from '@ainess/rsc-build'
import { nodeExternalRequires } from '@ainess/rsc-build/node-esm'
import { publishDirectory } from '@ainess/rsc-build/publish'
import { encodeWebAssetPath, parseWebManifest, webAssetBase, WEB_MANIFEST, type WebManifest } from '@ainess/rsc-client/manifest'
import { isRscIdentifier } from '@ainess/rsc/manifest'
import { build } from 'esbuild'
import { compileControllers } from './controller-build.js'

export type { WebManifest } from '@ainess/rsc-client/manifest'

export interface BuildWebOptions {
  readonly root?: string
  readonly outputDir: string
  readonly controllers?: string
  readonly layout: string
  readonly publicDir?: string
  readonly moduleId: string
  readonly buildId: string
  readonly retainSsrCssAssets?: boolean
  readonly signal?: AbortSignal
}

const require = createRequire(import.meta.url)
const sharedModules = [
  'react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react/compiler-runtime',
]
const clientEntry = 'client/site.js'
const clientNamespace = 'rsc-client'
const clientPrefix = `${clientNamespace}:`

function fromRoot(root: string, file: string): string {
  return relative(root, file).split(sep).join('/')
}

function importSource(path: string): string {
  return JSON.stringify(path)
}

async function compileBrowser(root: string, staging: string, layout: string, nodeEnv: string, assetBase: string) {
  const appRequire = createRequire(join(root, 'package.json'))
  const imports = Object.fromEntries(sharedModules.map(name =>
    [name, `${assetBase}/client/${name.replaceAll('/', '-')}.js`]))
  const entries: Record<string, string> = Object.fromEntries(sharedModules.map(name =>
    [name.replaceAll('/', '-'), clientPrefix + name]))
  entries.site = clientPrefix + 'site'
  const hydrate = importSource(require.resolve('@ainess/rsc-host/browser'))
  const site = `import { createElement } from 'react'
    import { hydrateRscHostPage } from ${hydrate}
    import Layout from ${importSource(layout)}
    await hydrateRscHostPage({ layout: views => createElement(Layout, null, views[0]) })
  `
  const result = await build({
    absWorkingDir: root, outdir: join(staging, 'client'), platform: 'browser',
    target: 'es2023', format: 'esm', bundle: true, splitting: true, jsx: 'automatic', minify: nodeEnv === 'production',
    entryPoints: entries, define: { 'process.env.NODE_ENV': JSON.stringify(nodeEnv) }, metafile: true,
    plugins: [{
      name: 'ainess-rsc-client',
      setup(builder) {
        builder.onResolve({ filter: new RegExp(`^${clientPrefix}`) }, ({ path }) => ({
          path: path.slice(clientPrefix.length), namespace: clientNamespace,
        }))
        builder.onResolve({ filter: /^[^./]/ }, ({ path }) => {
          if (sharedModules.includes(path)) return { path: appRequire.resolve(path) }
        })
        builder.onLoad({ filter: /.*/, namespace: clientNamespace }, ({ path }) => {
          if (path === 'site') return { contents: site, resolveDir: root }
          // Different RSC builds and the layout hydrate against the same React instance.
          const named = Object.keys(appRequire(path)).filter(name =>
            name !== 'default' && name !== '__esModule' && name !== 'module.exports')
          const id = importSource(path)
          // Keep a local value so esbuild's splitter does not derive an identifier from 'module.exports'.
          const contents = `import runtime from ${id}
            const shared = runtime
            export { shared as default, shared as 'module.exports' }
            export { ${named.join(', ')} } from ${id}`
          return { contents, resolveDir: root }
        })
      },
    }],
  })
  if (Object.values(result.metafile.outputs).some(output => output.cssBundle)) {
    throw new TypeError('Shared layout stylesheets must be supplied as public assets or through page components')
  }
  const clientAssets = Object.keys(result.metafile.outputs).map(file => fromRoot(staging, resolve(root, file))).sort()
  return { clientAssets, importMap: { imports } }
}

function compileLayout(root: string, staging: string, layout: string, nodeEnv: string) {
  return build({
    absWorkingDir: root, outfile: join(staging, 'layout.mjs'), entryPoints: [layout],
    bundle: true, packages: 'external', format: 'esm', platform: 'node', target: 'node22', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': JSON.stringify(nodeEnv) },
    plugins: [nodeExternalRequires()],
  })
}

async function copyPublic(directory: string, staging: string, signal?: AbortSignal): Promise<string[]> {
  const assets: string[] = []
  async function copy(path: string) {
    signal?.throwIfAborted()
    let files
    try {
      files = await readdir(join(directory, path), { withFileTypes: true })
    } catch (error) {
      if (!path && (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const file of files) {
      signal?.throwIfAborted()
      const item = join(path, file.name)
      if (file.isDirectory()) await copy(item)
      if (!file.isFile()) continue
      const destination = join(staging, 'public', item)
      await mkdir(dirname(destination), { recursive: true })
      await copyFile(join(directory, item), destination)
      assets.push(item.split(sep).join('/'))
    }
  }
  await copy('')
  return assets.sort()
}

async function generateEntries(staging: string, entries: Awaited<ReturnType<typeof compileControllers>>['entries']) {
  const adapters = join(staging, '.entries')
  await mkdir(adapters)
  const reactIs = importSource(require.resolve('react-is'))
  const result: Record<string, { source: string }> = {}
  for (const [id, { source, exportName }] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
    const file = join(adapters, id + '.mjs')
    const invalidPage = JSON.stringify(`Page export ${exportName} in ${source} must be a server component`)
    await writeFile(file, `import { ${JSON.stringify(exportName)} as Page } from ${importSource(source)}
      import { createElement } from 'react'
      import { isValidElementType } from ${reactIs}
      if ((typeof Page !== 'function' && typeof Page !== 'object') || !isValidElementType(Page) ||
        Page.$$typeof === Symbol.for('react.client.reference') || Page.$$typeof === Symbol.for('react.server.reference')) {
        throw new TypeError(${invalidPage})
      }
      export default function PageEntry({ input }) { return createElement(Page, input) }
    `)
    result[id] = { source: file }
  }
  return { entries: result, adapters }
}

function includesDirectory(parent: string, directory: string): boolean {
  const path = relative(parent, directory)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

async function resolvePublicDirectory(directory: string): Promise<string> {
  try {
    return await realpath(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return directory
    throw error
  }
}

/** Builds Controller and page artifacts without importing application Controller modules. */
export async function buildWeb(options: BuildWebOptions): Promise<WebManifest> {
  const { controllers = 'src/controllers', layout, publicDir = 'public', moduleId, buildId, retainSsrCssAssets, signal } = options
  if (!isRscIdentifier(moduleId) || !isRscIdentifier(buildId)) throw new TypeError('Invalid website build identity')
  const nodeEnv = process.env.NODE_ENV ?? 'development'
  signal?.throwIfAborted()
  const root = await realpath(resolve(options.root ?? process.cwd()))
  const outputDir = resolve(root, options.outputDir)
  const [parent, controllerDirectory, publicDirectory] = await Promise.all([
    realpath(dirname(outputDir)),
    resolveModuleDirectory(resolve(root, controllers)),
    resolvePublicDirectory(resolve(root, publicDir)),
  ])
  const destination = join(parent, basename(outputDir))
  if (includesDirectory(controllerDirectory, destination) || includesDirectory(publicDirectory, destination)) {
    throw new TypeError('Website output must be outside the Controller and public source directories')
  }
  return publishDirectory(destination, async (staging) => {
    const identity = { moduleId, buildId }
    const output = await compileControllers(root, controllerDirectory, join(staging, 'controllers'), identity, signal)
    const { entries, adapters } = await generateEntries(staging, output.entries)
    const assetBase = webAssetBase(moduleId, buildId)
    const layoutFile = resolve(root, layout)
    const [browser, serverLayout, rsc, assets] = await Promise.allSettled([
      compileBrowser(root, staging, layoutFile, nodeEnv, assetBase),
      compileLayout(root, staging, layoutFile, nodeEnv),
      buildRscModule({
        root, outputDir: join(staging, 'rsc'), ...identity, entries,
        browserSharedModules: sharedModules, retainSsrCssAssets, signal,
      }),
      copyPublic(publicDirectory, staging, signal),
    ])
    if (browser.status === 'rejected') throw browser.reason
    if (serverLayout.status === 'rejected') throw serverLayout.reason
    if (rsc.status === 'rejected') {
      const cancelled = signal?.aborted && Object.is(rsc.reason, signal.reason)
      if (!cancelled || assets.status !== 'rejected') throw rsc.reason
    }
    if (assets.status === 'rejected') throw assets.reason
    signal?.throwIfAborted()
    await rm(adapters, { recursive: true })
    const manifest = parseWebManifest({
      version: 1, build: identity, mode: nodeEnv === 'production' ? 'production' : 'development', layoutId: 'root',
      controllerDirectory: 'controllers', layoutEntry: 'layout.mjs', rscDirectory: 'rsc',
      clientEntry: `${assetBase}/${encodeWebAssetPath(clientEntry)}`, assetBase, ...browser.value,
      publicAssets: assets.value, pages: output.pages,
    })
    await writeFile(join(staging, WEB_MANIFEST), JSON.stringify(manifest, null, 2) + '\n', { signal })
    await writeFile(join(staging, 'package.json'), '{"type":"module"}\n', { signal })
    return manifest
  }, {
    signal,
    stagingPrefix: '.ainess-web-',
    outputExists: path => Object.assign(new Error(`Website output directory already exists: ${path}`), { code: 'EEXIST' }),
    cleanupFailed: (failure, cleanup) => new AggregateError([failure, cleanup], 'Website build and staging cleanup failed',
      { cause: failure }),
  })
}
