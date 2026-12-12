import { Readable } from 'node:stream'
import type { HttpRouteMiddleware, HttpService } from '@ainess/http'
import { bindHttpResponseSignal, getHttpRequestSignal } from '@ainess/http/request-signal'
import type { RscRenderRequest } from '@ainess/rsc'
import { prepareRscHtmlScripts, type RscHtmlScriptOptions } from '@ainess/rsc/html'
import { createRscFunctionHandler, type RscFunctionHandlerOptions } from '@ainess/rsc/http'
import { createRscSsrDecoder } from '@ainess/rsc/flight/ssr'
import { isAbortFromSignal, waitForSignal } from '@ainess/runtime/abort'
import {
  assertRscHostLiteralPath, prepareRscHostBuilds, type RscHostBuild, type RscHostBuildResolver,
} from './builds.js'
import { defaultMaxInlineFlightBytes, openRscHostDocument, type RscHostDocumentOptions } from './document.js'
import { rscNavigationMediaType, rscSlotHeader } from './navigation-shape.js'
import { encodeRscNavigation } from './navigation-stream.js'

type HttpRequest = Parameters<HttpRouteMiddleware>[0]

export interface RscHostPageContent {
  readonly slots: readonly Omit<RscRenderRequest, 'signal' | 'identifierPrefix'>[]
  readonly title?: string
  readonly lang?: string
  readonly nonce?: string
}

export type RscHostPageOptions = Pick<RscHostDocumentOptions, 'clientEntry' | 'importMap' | 'layout'> & {
  readonly path: string
}

export type RscHostPage = RscHostPageOptions & {
  resolve(request: HttpRequest, signal: AbortSignal): RscHostPageContent | Promise<RscHostPageContent>
}

export interface RscHostActions extends Omit<RscFunctionHandlerOptions<unknown>, 'signal'> {
  readonly path: string
}

export interface RscHostRendererOptions extends RscHtmlScriptOptions {
  readonly builds: readonly RscHostBuild[]
  readonly resolveBuild?: RscHostBuildResolver
  readonly assetsPath: string
  readonly action?: RscHostActions
  readonly maxInlineFlightBytes?: number
  readonly signal?: AbortSignal
}

export interface RscHostOptions extends RscHostRendererOptions {
  readonly pages: readonly RscHostPage[]
}

export interface RscHost {
  close(): Promise<void>
}

export interface RscHostRenderer extends RscHost {
  renderPage(request: HttpRequest, content: RscHostPageContent, page: RscHostPageOptions): Promise<void>
}

function validatePageOptions({ path, clientEntry }: RscHostPageOptions): void {
  if (typeof path !== 'string' || !path.startsWith('/') || /[?#]/.test(path)) {
    throw new TypeError('An RSC host page requires an HTTP route')
  }
  if (typeof clientEntry !== 'string' || !/^(?:\/(?!\/)|https?:\/\/)/i.test(clientEntry) || /[\s\\]/.test(clientEntry)) {
    throw new TypeError('An RSC host client entry must be a root-relative path or an HTTP URL')
  }
  const url = new URL(clientEntry, 'https://rsc-host.invalid')
  if (url.username || url.password) throw new TypeError('RSC host client entry URLs cannot contain credentials')
}

function validatePages(pages: readonly RscHostPage[]): void {
  if (!pages.length) throw new TypeError('Register at least one RSC host page')
  const paths = new Set<string>()
  for (const page of pages) {
    validatePageOptions(page)
    if (typeof page.resolve !== 'function') throw new TypeError('An RSC host page requires a resolver')
    if (paths.has(page.path)) throw new TypeError(`Duplicate RSC host page: ${page.path}`)
    paths.add(page.path)
  }
}

type PreparedBuilds = Awaited<ReturnType<typeof prepareRscHostBuilds>>

async function runForRequest(lifetime: AbortSignal, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const caller = getHttpRequestSignal()
  const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime
  try {
    signal.throwIfAborted()
    await run(signal)
  } catch (error) {
    if (!isAbortFromSignal(error, signal)) throw error
  }
}

function createPageRenderer(
  builds: PreparedBuilds,
  decode: RscHostDocumentOptions['decode'],
  documentOptions: Pick<RscHostDocumentOptions, 'actionPath' | 'maxInlineFlightBytes' | 'scripts'>,
) {
  return async (
    request: HttpRequest, { slots, title, lang, nonce }: RscHostPageContent,
    page: RscHostPageOptions, signal: AbortSignal,
  ): Promise<void> => {
    if (signal.aborted || request.res.destroyed) return
    request.vary('Accept')
    request.vary(rscSlotHeader)
    const navigation = request.accepts('html', rscNavigationMediaType) === rscNavigationMediaType
    const slot = navigation && request.get(rscSlotHeader)
    let indices: number[]
    if (slot) {
      const index = Number(slot)
      if (!/^(0|[1-9]\d*)$/.test(slot) || !Number.isSafeInteger(index)) {
        return request.throw(400, 'Invalid RSC page slot')
      }
      if (index >= slots.length) return request.throw(404, 'RSC page slot not found')
      indices = [index]
    } else {
      indices = slots.map((_, index) => index)
    }
    const selection = new AbortController()
    const selectionSignal = AbortSignal.any([signal, selection.signal])
    const selected = await Promise.all(indices.map(async index => {
      const { target: { moduleId, buildId, entryId }, input, context } = slots[index]
      const target = { moduleId, buildId, entryId }
      const build = await builds.resolve(target, selectionSignal)
      selectionSignal.throwIfAborted()
      if (!build?.entries.has(entryId)) return request.throw(404, 'RSC page entry not found')
      const open = async (streamSignal: AbortSignal) => {
        streamSignal.throwIfAborted()
        return build.renderer.render({ target, input, context, identifierPrefix: String(index), signal: streamSignal })
      }
      return { build, open }
    })).finally(() => selection.abort())
    if (signal.aborted || request.res.destroyed) return
    const buildsUsed = new Set(selected.map(({ build }) => build))
    const browserBuilds = [...buildsUsed].flatMap(({ browser }) => browser ? [browser] : [])
    const slotStyles = selected.map(({ build }) => build.styles)
    const open = selected.map(slot => slot.open)
    let source: AsyncIterable<Uint8Array>
    if (navigation) {
      source = encodeRscNavigation({
        page: page.path, clientEntry: page.clientEntry, importMap: page.importMap,
        mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
        builds: browserBuilds, totalSlots: slots.length, slots: indices, slotStyles, title, lang,
        actionPath: documentOptions.actionPath,
      }, open, signal)
      request.set('Cache-Control', 'no-store')
      request.type = rscNavigationMediaType
    } else {
      const styles = [...new Set(slotStyles.flat())]
      source = openRscHostDocument({
        ...documentOptions, open, decode, browserBuilds, slotStyles, styles, signal, pagePath: page.path,
        clientEntry: page.clientEntry, importMap: page.importMap, layout: page.layout, title, lang, nonce,
      })
      if (!request.response.get('Cache-Control')) request.set('Cache-Control', 'no-store')
      request.type = 'html'
    }
    const body = Readable.from(source, { signal, objectMode: false })
    bindHttpResponseSignal(body, signal)
    request.body = body
  }
}

/** Prepares immutable builds and registers the routes owned by this host. */
export async function mountRscHost(
  http: Pick<HttpService, 'route'>,
  options: RscHostOptions,
): Promise<RscHost> {
  options.signal?.throwIfAborted()
  validatePages(options.pages)
  const { close } = await mountHost(http, options, options.pages)
  return { close }
}

/** Mounts build resources and prepares rendering for routes owned by application Controllers. */
export function mountRscHostRenderer(
  http: Pick<HttpService, 'route'>,
  options: RscHostRendererOptions,
): Promise<RscHostRenderer> {
  return mountHost(http, options, [])
}

async function mountHost(
  http: Pick<HttpService, 'route'>,
  options: RscHostRendererOptions,
  pages: readonly RscHostPage[],
): Promise<RscHostRenderer> {
  const {
    builds: registrations, resolveBuild, assetsPath, action, maxInlineFlightBytes = defaultMaxInlineFlightBytes, signal,
  } = options
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(maxInlineFlightBytes) || maxInlineFlightBytes <= 0) {
    throw new TypeError('The inline Flight limit must be a positive safe integer')
  }
  if (action) assertRscHostLiteralPath(action.path, 'RSC host action path')
  const scripts = prepareRscHtmlScripts(options)
  const lifetime = new AbortController()
  const dynamic = resolveBuild && { resolveBuild, signal: lifetime.signal }
  const builds = await prepareRscHostBuilds(registrations, assetsPath, signal, dynamic)
  signal?.throwIfAborted()
  const disposers: (() => void | Promise<void>)[] = []
  let closing: Promise<void> | undefined
  const close = () => closing ??= Promise.resolve().then(async () => {
    lifetime.abort()
    const failures = []
    for (const dispose of disposers.reverse()) {
      try {
        await dispose()
      } catch (error) {
        failures.push(error)
      }
    }
    disposers.length = 0
    if (failures.length) throw new AggregateError(failures, 'RSC host route cleanup failed')
  })

  try {
    const assetsPathPattern = `${assetsPath}/*`
    const assets: HttpRouteMiddleware = (request, next) =>
      runForRequest(lifetime.signal, signal => builds.assets(request, next, signal))
    disposers.push(http.route('GET', assetsPathPattern, assets))
    disposers.push(http.route('HEAD', assetsPathPattern, assets))
    if (action) {
      const handle = createRscFunctionHandler(builds, {
        authorize: action.authorize, maxRequestBytes: action.maxRequestBytes, signal: lifetime.signal,
      })
      disposers.push(http.route('POST', action.path, handle))
    }
    const render = createPageRenderer(builds, createRscSsrDecoder(builds.loadClientModule), {
      actionPath: action?.path, maxInlineFlightBytes, scripts,
    })
    for (const page of pages) {
      signal?.throwIfAborted()
      disposers.push(http.route('GET', page.path, request => runForRequest(lifetime.signal, async signal => {
        const content = await waitForSignal(Promise.resolve(page.resolve(request, signal)), signal)
        await render(request, content, page, signal)
      })))
    }
    signal?.throwIfAborted()
    return {
      async renderPage(request, content, page) {
        validatePageOptions(page)
        await runForRequest(lifetime.signal, signal => render(request, content, page, signal))
      },
      close,
    }
  } catch (error) {
    try {
      await close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'RSC host startup and cleanup failed', { cause: error })
    }
    throw error
  }
}
