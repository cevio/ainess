import { restoreRscHtmlScripts } from '@ainess/rsc/html/browser'
import { createRscBrowserDecoder, createRscHttpFunctionTransport } from '@ainess/rsc/flight/browser'
import { createRscClientModuleLoader } from '@ainess/rsc/flight/modules'
import { createAbortScope, waitForSignal } from '@ainess/runtime'
import { hydrateRoot, type HydrationOptions } from 'react-dom/client'
import { createRscNavigationImportMaps } from './browser-import-maps.js'
import { attachRscHostNavigation, type RscHostBrowserRoot, type RscHostNavigationPage } from './browser-navigation.js'
import { styledPage } from './browser-styles.js'
import type { ReceivedRscNavigationMetadata } from './navigation-shape.js'
import {
  composePage, pagePayloadId, pageRootId, type RscHostLayout, type RscHostPagePayload,
} from './page-shape.js'

export type { RscHostLayout } from './page-shape.js'
export type { RscHostBrowserRoot, RscHostNavigationPage } from './browser-navigation.js'

export interface RscHostHydrationOptions extends Pick<HydrationOptions, 'onRecoverableError'> {
  readonly layout?: RscHostLayout
  readonly resolveLayout?: (page: RscHostNavigationPage) => RscHostLayout | undefined
  readonly signal?: AbortSignal
}

function initialPayload(): RscHostPagePayload {
  const script = document.getElementById(pagePayloadId)
  if (!script?.textContent) throw new Error('Missing the RSC host page data')
  // The host writes this JSON into the document. Client build IDs are checked by the Flight loader.
  const payload = JSON.parse(script.textContent) as RscHostPagePayload
  if (!payload || (payload.mode !== 'development' && payload.mode !== 'production') ||
    !Array.isArray(payload.builds) || !Array.isArray(payload.streams) ||
    (payload.hasComponentScripts !== undefined && payload.hasComponentScripts !== true) ||
    (payload.actionPath !== undefined && typeof payload.actionPath !== 'string')) {
    throw new TypeError('Invalid RSC host page data')
  }
  return payload
}

function fromBase64(encoded: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.from(atob(encoded), character => character.charCodeAt(0)))
      controller.close()
    },
  })
}

export async function hydrateRscHostPage(options: RscHostHydrationOptions = {}): Promise<RscHostBrowserRoot> {
  const { onRecoverableError } = options
  const lifetime = new AbortController()
  const scope = options.signal && createAbortScope([options.signal, lifetime.signal])
  const signal = scope?.signal ?? lifetime.signal
  try {
    signal.throwIfAborted()
    const root = document.getElementById(pageRootId)
    if (!root) throw new Error('Missing the RSC host page hydration root')

    const applyImportMap = createRscNavigationImportMaps(document)
    const payload = initialPayload()
    function decoder({ builds, mode, actionPath }: Pick<ReceivedRscNavigationMetadata, 'builds' | 'mode' | 'actionPath'>) {
      const load = createRscClientModuleLoader(builds.map(({ moduleId, buildId, url }) => ({
        moduleId, buildId, load: () => import(new URL(url, document.baseURI).href),
      })))
      return createRscBrowserDecoder(load, {
        mode, functions: actionPath ? { request: createRscHttpFunctionTransport(actionPath), signal } : undefined,
      })
    }
    const decode = decoder(payload)
    const views = await waitForSignal(Promise.all(payload.streams.map(encoded => decode(fromBase64(encoded)))), signal)
    if (payload.hasComponentScripts) await restoreRscHtmlScripts(root.ownerDocument.body, signal)
    signal.throwIfAborted()
    const url = new URL(document.URL)
    const path = payload.pagePath ?? url.pathname
    const resolveLayout = options.resolveLayout ?? (() => options.layout)
    const layout = resolveLayout({ path, url, clientEntry: payload.clientEntry ?? '' })
    signal.throwIfAborted()
    const content = composePage(views, layout)
    signal.throwIfAborted()
    const hydrated = hydrateRoot(root, styledPage(content), { onRecoverableError })
    return attachRscHostNavigation({
      root: hydrated, document, lifetime, signal, disposeScope: scope?.dispose, applyImportMap,
      layout: resolveLayout, decode: decoder,
      initial: { path, url, layout, views, slotStyles: payload.slotStyles ?? views.map(() => []),
        title: document.title, lang: document.documentElement.getAttribute('lang') },
    })
  } catch (error) {
    lifetime.abort(error)
    scope?.dispose()
    throw error
  }
}
