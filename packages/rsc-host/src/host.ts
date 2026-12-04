import { Readable } from 'node:stream'
import type { HttpRouteMiddleware, HttpService } from '@ainess/http'
import { getHttpRequestSignal } from '@ainess/http/request-signal'
import type { RscRenderRequest } from '@ainess/rsc'
import { isRscDeferredScriptLimit } from '@ainess/rsc/html'
import { createRscFunctionHandler, type RscFunctionHandlerOptions } from '@ainess/rsc/http'
import { createRscSsrDecoder } from '@ainess/rsc/flight/ssr'
import { waitForSignal } from '@ainess/runtime/abort'
import { assertRscHostLiteralPath, prepareRscHostBuilds, type RscHostBuild } from './builds.js'
import { openRscHostDocument, type RscHostDocumentOptions } from './document.js'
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

export interface RscHostRendererOptions {
  readonly builds: readonly RscHostBuild[]
  readonly assetsPath: string
  readonly action?: RscHostActions
  readonly maxInlineFlightBytes?: number
  readonly maxDeferredScriptBytes?: number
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

function requestLifetime(lifetime: AbortSignal): AbortSignal {
  const caller = getHttpRequestSignal()
  return caller ? AbortSignal.any([caller, lifetime]) : lifetime
}

function createPageRenderer(
  builds: PreparedBuilds,
  decode: RscHostDocumentOptions['decode'],
  documentOptions: Pick<RscHostDocumentOptions, 'actionPath' | 'maxInlineFlightBytes' | 'maxDeferredScriptBytes'>,
) {
  return (
    request: HttpRequest, { slots, title, lang, nonce }: RscHostPageContent, page: RscHostPageOptions, signal: AbortSignal,
  ): void => {
    if (signal.aborted || request.res.destroyed) return
    request.vary('Accept')
    request.vary(rscSlotHeader)
    const navigation = request.accepts('html', rscNavigationMediaType) === rscNavigationMediaType
    const slot = navigation && request.get(rscSlotHeader)
    if (slot && (!/^(0|[1-9]\d*)$/.test(slot) || !Number.isSafeInteger(Number(slot)))) {
      return request.throw(400, 'Invalid RSC page slot')
    }
    if (slot && Number(slot) >= slots.length) return request.throw(404, 'RSC page slot not found')
    const indices = slot ? [Number(slot)] : slots.map((_, index) => index)
    const records = indices.map(index => {
      const { target } = slots[index]
      const build = builds.lookup(target)
      if (!build?.manifest.entries.includes(target.entryId)) return request.throw(404, 'RSC page entry not found')
      return build
    })
    const open = indices.map(index => {
      const { target, input, context } = slots[index]
      return (streamSignal: AbortSignal) => builds.render({
        target, input, context, identifierPrefix: String(index), signal: streamSignal,
      })
    })
    const browserBuilds = [...new Set(records)].flatMap(({ browser }) => browser ? [browser] : [])
    const slotStyles = records.map(build => build.styles)
    if (navigation) {
      const flight = encodeRscNavigation({
        page: page.path, clientEntry: page.clientEntry, importMap: page.importMap,
        mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
        builds: browserBuilds, totalSlots: slots.length, slots: indices, slotStyles, title, lang,
        actionPath: documentOptions.actionPath,
      }, open, signal)
      request.set('Cache-Control', 'no-store')
      request.type = rscNavigationMediaType
      request.body = Readable.from(flight, { signal, objectMode: false })
      return
    }
    const styles = [...new Set(slotStyles.flat())]
    const document = openRscHostDocument({
      ...documentOptions, open, decode, browserBuilds, slotStyles, styles, signal, pagePath: page.path,
      clientEntry: page.clientEntry, importMap: page.importMap, layout: page.layout, title, lang, nonce,
    })
    if (!request.response.get('Cache-Control')) request.set('Cache-Control', 'no-store')
    request.type = 'html'
    request.body = Readable.from(document, { signal, objectMode: false })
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
  const { builds: registrations, assetsPath, action, maxInlineFlightBytes, maxDeferredScriptBytes, signal } = options
  signal?.throwIfAborted()
  if (maxInlineFlightBytes !== undefined && (!Number.isSafeInteger(maxInlineFlightBytes) || maxInlineFlightBytes <= 0)) {
    throw new TypeError('The inline Flight limit must be a positive safe integer')
  }
  if (action) assertRscHostLiteralPath(action.path, 'RSC host action path')
  if (!isRscDeferredScriptLimit(maxDeferredScriptBytes)) {
    throw new TypeError('The deferred script limit must be a positive safe integer')
  }
  const builds = await prepareRscHostBuilds(registrations, assetsPath, signal)
  signal?.throwIfAborted()
  const lifetime = new AbortController()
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
    const assets = `${assetsPath}/*`
    disposers.push(http.route('GET', assets, builds.assets))
    disposers.push(http.route('HEAD', assets, builds.assets))
    if (action) {
      const handle = createRscFunctionHandler(builds, {
        authorize: action.authorize, maxRequestBytes: action.maxRequestBytes, signal: lifetime.signal,
      })
      disposers.push(http.route('POST', action.path, handle))
    }
    const render = createPageRenderer(builds, createRscSsrDecoder(builds.loadClientModule), {
      actionPath: action?.path, maxInlineFlightBytes, maxDeferredScriptBytes,
    })
    for (const page of pages) {
      signal?.throwIfAborted()
      disposers.push(http.route('GET', page.path, async request => {
        const requestSignal = requestLifetime(lifetime.signal)
        try {
          requestSignal.throwIfAborted()
          const content = await waitForSignal(Promise.resolve(page.resolve(request, requestSignal)), requestSignal)
          render(request, content, page, requestSignal)
        } catch (error) {
          if (!requestSignal.aborted && !request.res.destroyed) throw error
        }
      }))
    }
    signal?.throwIfAborted()
    return {
      async renderPage(request, content, page) {
        validatePageOptions(page)
        render(request, content, page, requestLifetime(lifetime.signal))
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
