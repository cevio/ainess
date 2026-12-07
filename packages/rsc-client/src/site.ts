import { createReadStream } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { HttpRouteMiddleware, HttpService } from '@ainess/http'
import { loadHttpControllers } from '@ainess/http/controllers'
import { getHttpRequestSignal } from '@ainess/http/request-signal'
import type { RscFunctionInvoker, RscRenderer, RscRenderRequest } from '@ainess/rsc'
import { openRscArtifact } from '@ainess/rsc/artifact'
import { startRscArtifactWorker } from '@ainess/rsc/worker'
import { mountRscHostRenderer, type RscHostActions, type RscHostRenderer } from '@ainess/rsc-host'
import { isAbortFromSignal, waitForSignal } from '@ainess/runtime/abort'
import { normalizeInject, watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { createElement, type ComponentType, type ReactElement, type ReactNode } from 'react'
import { isValidElementType } from 'react-is'
import { parseWebManifest, WEB_MANIFEST, webMode, type WebManifest } from './manifest.js'

type HttpRequest = Parameters<HttpRouteMiddleware>[0]
type PageTarget = RscRenderRequest['target']
type WebPage = (
  request: HttpRequest, entryId: string, props: Record<string, unknown>, metadata?: WebMetadata,
) => Promise<void>

export interface WebOptions {
  readonly directory: string
  readonly title?: string
  readonly lang?: string
  readonly inject?: readonly string[]
  readonly context?: (request: HttpRequest) => unknown | Promise<unknown>
  readonly renderer?: RscRenderer
  readonly functions?: RscFunctionInvoker
  readonly action?: RscHostActions
  readonly signal?: AbortSignal
}

type WebMetadata = Pick<WebOptions, 'title' | 'lang'>

interface SiteConfiguration {
  readonly signal: AbortSignal
  readonly readMetadata: () => WebMetadata
}

// Published Controllers can resolve a different installation than the plugin that mounted them.
const requestPagesKey = Symbol.for('@ainess/rsc-client/request-pages/v1')
const globals = globalThis as typeof globalThis & { [requestPagesKey]?: WeakMap<object, Map<string, WebPage>> }
const mountedPages = globals[requestPagesKey] ??= new WeakMap()

function buildKey({ moduleId, buildId }: WebManifest['build']): string {
  return `${moduleId}/${buildId}`
}

/** Render an imported page component from a compiled HTTP Controller. */
export function renderPage(request: HttpRequest, page: ReactElement): Promise<void>
/** @internal Compiler target for Controller calls processed by buildWeb. */
export function renderPage(request: HttpRequest, target: PageTarget, props: Record<string, unknown>): Promise<void>
export async function renderPage(
  request: HttpRequest, page: ReactElement | PageTarget, props?: Record<string, unknown>,
): Promise<void> {
  if (!('entryId' in page)) {
    throw new TypeError('Controller renderPage() needs the generated entry reference from buildWeb()')
  }
  if (props == null) throw new TypeError('A generated website page reference requires props')
  const handle = mountedPages.get(request)?.get(buildKey(page))
  if (!handle) throw new Error(`No web publication is installed for ${buildKey(page)}`)
  await handle(request, page.entryId, props)
}

async function publicationFile(root: string, path: string): Promise<string> {
  const file = await realpath(join(root, path))
  const local = relative(root, file)
  if (!local || local === '..' || local.startsWith('../') || local.startsWith('..\\') || isAbsolute(local)) {
    throw new TypeError(`Web publication file escapes its directory: ${path}`)
  }
  return file
}

async function prepareAssets(root: string, manifest: WebManifest, signal: AbortSignal) {
  return Promise.all([
    ...manifest.clientAssets.map(path => ({ path, url: `${manifest.assetBase}/${path}`, immutable: true })),
    ...manifest.publicAssets.map(path => ({ path: `public/${path}`, url: `/${path}`, immutable: false })),
  ].map(async ({ path, url, immutable }) => {
    signal.throwIfAborted()
    const file = await realpath(join(root, path))
    if (!file.startsWith(join(root, immutable ? 'client' : 'public') + sep)) {
      throw new TypeError(`Web publication asset escapes its public directory: ${path}`)
    }
    const metadata = await stat(file)
    if (!metadata.isFile()) throw new TypeError(`Web publication asset must be a file: ${path}`)
    const handle: HttpRouteMiddleware = request => {
      if (immutable) request.set('Cache-Control', 'public, max-age=31536000, immutable')
      request.type = extname(file) || 'application/octet-stream'
      request.length = metadata.size
      if (request.method === 'HEAD') request.status = 200
      else request.body = createReadStream(file, { signal: getHttpRequestSignal() })
    }
    return { url, handle }
  }))
}

async function loadLayout(file: string, signal: AbortSignal): Promise<ComponentType<{ children?: ReactNode }>> {
  signal.throwIfAborted()
  const { default: Layout }: { default?: unknown } = await waitForSignal(import(pathToFileURL(file).href), signal)
  signal.throwIfAborted()
  if ((typeof Layout !== 'function' && typeof Layout !== 'object') || !isValidElementType(Layout)) {
    throw new TypeError('The web layout must export a default component')
  }
  return Layout as ComponentType<{ children?: ReactNode }>
}

function attachPages(http: HttpService, key: string, render: WebPage, readMetadata?: () => WebMetadata): void {
  http.use(async (request, next) => {
    const metadata = readMetadata?.()
    const page: WebPage = metadata ? (request, entryId, props) => render(request, entryId, props, metadata) : render
    let pages = mountedPages.get(request)
    if (!pages) mountedPages.set(request, pages = new Map())
    pages.set(key, page)
    try {
      await next()
    } finally {
      if (pages.get(key) === page) {
        pages.delete(key)
        if (!pages.size) mountedPages.delete(request)
      }
    }
  })
}

function createPageRenderer(
  host: RscHostRenderer, manifest: WebManifest, entries: ReadonlySet<string>,
  Layout: ComponentType<{ children?: ReactNode }>, options: WebOptions, lifetime: AbortSignal,
): WebPage {
  const layout = (views: readonly ReactNode[]) => createElement(Layout, null, views[0])
  return async (request, entryId, props, metadata) => {
    if (!entries.has(entryId)) return request.throw(404, 'Unknown website page entry')
    let context: unknown = null
    if (options.context) {
      const caller = getHttpRequestSignal()
      const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime
      try {
        signal.throwIfAborted()
        context = await waitForSignal(Promise.resolve(options.context(request)), signal)
        signal.throwIfAborted()
      } catch (error) {
        if (isAbortFromSignal(error, signal)) return
        throw error
      }
    }
    const { title, lang } = metadata ?? options
    await host.renderPage(request, {
      slots: [{ target: { ...manifest.build, entryId }, input: props, context }],
      title, lang,
    }, { path: request.path, clientEntry: manifest.clientEntry, importMap: manifest.importMap, layout })
  }
}

export function createSite(options: WebOptions) {
  const required = ['http', ...normalizeInject(options.inject, 'Web Controller inject')]
  return {
    name: 'rsc-client',
    inject: required,
    async apply(ctx: Context, configuration?: SiteConfiguration) {
      const lifetime = new AbortController()
      const external = configuration?.signal ?? options.signal
      const signal = external ? AbortSignal.any([lifetime.signal, external]) : lifetime.signal
      const stopWatchingStartup = watchStartupInterruption(ctx, () => lifetime.abort())
      const stopWatchingService = ctx.on('internal/service', (name) => {
        if (required.includes(name) && ctx.get(name) === undefined) lifetime.abort()
      })
      try {
        await ctx.effect(async function* () {
          signal.throwIfAborted()
          const root = await realpath(resolve(options.directory))
          const manifestData = await readFile(join(root, WEB_MANIFEST), { encoding: 'utf8', signal })
          const manifest = parseWebManifest(JSON.parse(manifestData))
          if (manifest.mode !== webMode()) throw new Error(`The web publication requires NODE_ENV mode ${manifest.mode}`)
          const rscDirectory = await publicationFile(root, manifest.rscDirectory)
          const artifact = await openRscArtifact(rscDirectory, { signal })
          const { manifest: rsc } = artifact
          const entries = new Set(manifest.pages.map(page => page.entryId))
          if (buildKey(rsc) !== buildKey(manifest.build) || [...entries].some(entry => !rsc.entries.includes(entry))) {
            throw new TypeError('Web manifest does not match its RSC publication')
          }
          const layoutFile = await publicationFile(root, manifest.layoutEntry)
          const Layout = await loadLayout(layoutFile, signal)
          const assets = await prepareAssets(root, manifest, signal)

          let renderer = options.renderer
          let functions = options.functions
          if (!renderer) {
            const worker = await startRscArtifactWorker(artifact, { signal })
            yield () => worker.close()
            renderer = worker
            functions ??= worker.functions
          }
          const host = await mountRscHostRenderer(ctx.http, {
            builds: [{ directory: artifact.root, artifact, renderer, functions }],
            assetsPath: `${manifest.assetBase}/rsc`, action: options.action, signal,
          })
          yield () => {
            lifetime.abort()
            return host.close()
          }
          for (const { url, handle } of assets) yield ctx.http.routeLiteral('GET', url, handle)
          const controllers = await publicationFile(root, manifest.controllerDirectory)
          const render = createPageRenderer(host, manifest, entries, Layout, options, lifetime.signal)
          attachPages(ctx.http, buildKey(manifest.build), render, configuration?.readMetadata)
          signal.throwIfAborted()
          await waitForSignal(loadHttpControllers(ctx, { directory: controllers }), signal)
          signal.throwIfAborted()
        }, 'rscClient()')
      } catch (error) {
        if (signal.reason !== lifetime.signal.reason || !isAbortFromSignal(error, lifetime.signal)) throw error
      } finally {
        stopWatchingStartup()
        await stopWatchingService()
      }
    },
  }
}
