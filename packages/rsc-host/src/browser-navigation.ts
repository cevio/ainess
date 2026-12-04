import { createAbortScope, waitForSignal } from '@ainess/runtime'
import { startTransition, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import type { createRscNavigationImportMaps } from './browser-import-maps.js'
import { decodeRscNavigation } from './navigation-stream.js'
import { rscNavigationMediaType, rscSlotHeader, type ReceivedRscNavigationMetadata } from './navigation-shape.js'
import { composePage, hostStyleAttribute, type RscHostLayout } from './page-shape.js'

export interface RscHostNavigationPage {
  readonly path: string
  readonly url: URL
  readonly clientEntry: string
}

export interface RscHostBrowserRoot extends Root {
  navigate(url: string | URL, options?: { signal?: AbortSignal }): Promise<void>
  refreshSlot(index: number, url?: string | URL, options?: { signal?: AbortSignal }): Promise<void>
}

interface BrowserPage {
  readonly url: URL
  readonly path: string
  readonly views: readonly ReactNode[]
  readonly slotStyles: readonly (readonly string[])[]
  readonly layout?: RscHostLayout
  readonly title: string
  readonly lang: string | null
}

interface BrowserNavigationOptions {
  readonly root: Root
  readonly document: Document
  readonly initial: BrowserPage
  readonly lifetime: AbortController
  readonly signal: AbortSignal
  readonly disposeScope?: () => void
  readonly applyImportMap: ReturnType<typeof createRscNavigationImportMaps>
  layout(page: RscHostNavigationPage): RscHostLayout | undefined
  decode(metadata: ReceivedRscNavigationMetadata): (stream: ReadableStream<Uint8Array>) => PromiseLike<ReactNode>
}

function ownedStyles(document: Document) {
  const links = new Map<string, HTMLLinkElement>()
  let last: HTMLLinkElement | undefined
  for (const link of document.head.querySelectorAll<HTMLLinkElement>(`link[rel="stylesheet"][${hostStyleAttribute}]`)) {
    const path = link.getAttribute('href')
    if (path) {
      links.set(path, link)
      last = link
    }
  }
  const end = document.createComment('ainess-rsc-styles')
  document.head.insertBefore(end, last?.nextSibling ?? null)
  function sync(paths: ReadonlySet<string>) {
    for (const [path, link] of links) {
      if (paths.has(path)) continue
      link.remove()
      links.delete(path)
    }
    // Match a fresh document's cascade without moving application-owned stylesheets.
    let next: ChildNode = end
    for (const path of [...paths].reverse()) {
      let link = links.get(path)
      if (!link) {
        link = document.createElement('link')
        link.rel = 'stylesheet'
        link.setAttribute(hostStyleAttribute, '')
        link.href = path
        links.set(path, link)
        next.before(link)
      } else if (link.nextSibling !== next && !(link.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING)) {
        next.before(link)
      }
      next = link
    }
  }
  return {
    sync,
    dispose() {
      sync(new Set())
      end.remove()
    },
  }
}

interface SlotValue {
  readonly view: ReactNode
  readonly styles: readonly string[]
}

interface SlotRefresh {
  readonly controller: AbortController
  preview?: SlotValue
}

interface PageNavigation {
  readonly controller: AbortController
  readonly refreshed: Set<number>
  shown: boolean
}

function withSlot(page: BrowserPage, index: number, value: SlotValue): BrowserPage {
  const views = [...page.views]
  const slotStyles = [...page.slotStyles]
  views[index] = value.view
  slotStyles[index] = value.styles
  return { ...page, views, slotStyles }
}

export function attachRscHostNavigation(options: BrowserNavigationOptions): RscHostBrowserRoot {
  const { root, document, initial, lifetime, signal: rootSignal, applyImportMap, disposeScope } = options
  const stylesheets = ownedStyles(document)
  const unmount = root.unmount.bind(root)
  const refreshes = new Map<number, SlotRefresh>()
  let navigation: PageNavigation | undefined
  let current = initial
  let title = initial.title
  let lang = initial.lang
  let renderRevision = 0

  // The page retains the latest underlying slot values while incomplete refreshes are shown on top.
  function render() {
    if (lifetime.signal.aborted) return
    const revision = ++renderRevision
    const views = [...current.views]
    const styles = new Set<string>()
    for (let index = 0; index < views.length; index++) {
      const preview = refreshes.get(index)?.preview
      if (preview) views[index] = preview.view
      for (const path of preview?.styles ?? current.slotStyles[index]) styles.add(path)
    }
    const content = composePage(views, current.layout)
    // The layout can cancel an update and synchronously render the restored page.
    if (revision !== renderRevision || lifetime.signal.aborted) return
    stylesheets.sync(styles)
    if (current.title !== title) {
      title = current.title
      document.title = title
    }
    if (current.lang !== lang) {
      lang = current.lang
      if (lang === null) document.documentElement.removeAttribute('lang')
      else document.documentElement.lang = lang
    }
    startTransition(() => root.render(content))
  }

  function cancelRefreshes(reason?: unknown) {
    const running = [...refreshes.values()]
    refreshes.clear()
    for (const refresh of running) refresh.controller.abort(reason)
    return running.some(refresh => refresh.preview !== undefined)
  }

  function target(destination: string | URL, caller?: AbortSignal): URL {
    rootSignal.throwIfAborted()
    caller?.throwIfAborted()
    const url = new URL(destination, current.url)
    if (url.origin !== document.location.origin || url.username || url.password) {
      throw new TypeError('RSC navigation requires a URL on the current origin')
    }
    return url
  }

  async function receive(
    url: URL, slot: number | 'page', before: BrowserPage, signal: AbortSignal,
    prepare: (metadata: ReceivedRscNavigationMetadata) => (index: number, value: SlotValue) => void,
  ) {
    const headers = new Headers({ Accept: rscNavigationMediaType })
    if (slot !== 'page') headers.set(rscSlotHeader, String(slot))
    const response = await waitForSignal(fetch(url, { headers, signal, redirect: 'error', credentials: 'same-origin' }), signal)
    const { body } = response
    const media = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (!response.ok || !body || media !== rscNavigationMediaType) {
      void body?.cancel().catch(() => {})
      throw new Error(`Expected RSC navigation response (HTTP ${response.status})`)
    }
    const { metadata, views, completed } = await decodeRscNavigation(body, signal, metadata => {
      const matches = slot === 'page'
        ? metadata.totalSlots === metadata.slots.length && metadata.slots.every((id, i) => id === i)
        : metadata.page === before.path && metadata.totalSlots === before.views.length &&
          metadata.slots.length === 1 && metadata.slots[0] === slot
      if (!matches) throw new Error('RSC navigation response does not match the requested page or slot')
      const decode = options.decode(metadata)
      applyImportMap(metadata.importMap, url)
      return decode
    })
    signal.throwIfAborted()
    const accept = prepare(metadata)
    await Promise.all([completed, ...views.map(async (pending, i) => {
      const view = await pending
      signal.throwIfAborted()
      accept(metadata.slots[i], { view, styles: metadata.slotStyles[i] })
    })])
    signal.throwIfAborted()
  }

  async function navigate(destination: string | URL, { signal: caller }: { signal?: AbortSignal } = {}) {
    const url = target(destination, caller)
    navigation?.controller.abort()
    if (cancelRefreshes()) render()
    const before = current
    const controller = new AbortController()
    const operation: PageNavigation = { controller, refreshed: new Set(), shown: false }
    navigation = operation
    const { signal, dispose } = createAbortScope([controller.signal, rootSignal, ...(caller ? [caller] : [])])
    const rollback = () => {
      if (navigation !== operation) return
      navigation = undefined
      if (!operation.shown) return
      cancelRefreshes(signal.reason)
      current = before
      render()
    }
    signal.addEventListener('abort', rollback, { once: true })
    try {
      await receive(url, 'page', before, signal, metadata => {
        const layout = options.layout({ path: metadata.page, url, clientEntry: metadata.clientEntry })
        signal.throwIfAborted()
        const page: BrowserPage = {
          url, path: metadata.page, layout,
          views: Array.from({ length: metadata.totalSlots }, () => null), slotStyles: metadata.slotStyles,
          title: metadata.title ?? '', lang: metadata.lang ?? null,
        }
        if (!metadata.totalSlots) {
          operation.shown = true
          current = page
          render()
        }
        return (index, value) => {
          if (operation.refreshed.has(index)) return
          current = withSlot(operation.shown ? current : page, index, value)
          operation.shown = true
          if (!refreshes.get(index)?.preview) render()
        }
      })
      signal.throwIfAborted()
    } catch (error) {
      controller.abort(error)
      throw error
    } finally {
      signal.removeEventListener('abort', rollback)
      dispose()
      if (navigation === operation) navigation = undefined
    }
  }

  async function refreshSlot(
    index: number, destination: string | URL = current.url, { signal: caller }: { signal?: AbortSignal } = {},
  ) {
    const url = target(destination, caller)
    if (!Number.isSafeInteger(index) || index < 0 || index >= current.views.length) {
      throw new RangeError('Unknown RSC page slot')
    }
    if (navigation && !navigation.shown) navigation.controller.abort()
    refreshes.get(index)?.controller.abort()
    const controller = new AbortController()
    const refresh: SlotRefresh = { controller }
    refreshes.set(index, refresh)
    const { signal, dispose } = createAbortScope([controller.signal, rootSignal, ...(caller ? [caller] : [])])
    const rollback = () => {
      if (refreshes.get(index) !== refresh) return
      refreshes.delete(index)
      if (refresh.preview) render()
    }
    signal.addEventListener('abort', rollback, { once: true })
    try {
      await receive(url, index, current, signal, () => (_index, value) => {
        refresh.preview = value
        render()
      })
      signal.throwIfAborted()
      // A single-slot response is validated before decoding and yields exactly one slot value.
      current = withSlot(current, index, refresh.preview!)
      navigation?.refreshed.add(index)
    } catch (error) {
      controller.abort(error)
      throw error
    } finally {
      signal.removeEventListener('abort', rollback)
      dispose()
      if (refreshes.get(index) === refresh) refreshes.delete(index)
    }
  }

  return Object.assign(root, {
    navigate, refreshSlot,
    unmount() {
      lifetime.abort()
      disposeScope?.()
      stylesheets.dispose()
      unmount()
    },
  })
}
