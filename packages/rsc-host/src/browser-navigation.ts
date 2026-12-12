import { createAbortScope, waitForSignal } from '@ainess/runtime'
import { startTransition, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import type { createRscNavigationImportMaps } from './browser-import-maps.js'
import { ownedStyles, styledPage, type PreparedStyles } from './browser-styles.js'
import { decodeRscNavigation } from './navigation-stream.js'
import { rscNavigationMediaType, rscSlotHeader, type ReceivedRscNavigationMetadata } from './navigation-shape.js'
import { composePage, type RscHostLayout } from './page-shape.js'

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

interface SlotValue {
  readonly view: ReactNode
  readonly styles: readonly string[]
}

interface Update {
  readonly controller: AbortController
  readonly styles: Map<number, PreparedStyles>
}

interface SlotRefresh extends Update {
  preview?: SlotValue
}

interface PageNavigation extends Update {
  readonly before: BrowserPage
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
  const orderWaiters = new Set<() => void>()
  let navigation: PageNavigation | undefined
  let current = initial
  let title = initial.title
  let lang = initial.lang
  let renderRevision = 0

  function invalidateOrder() {
    for (const wake of orderWaiters) wake()
    orderWaiters.clear()
  }

  // React can still be showing an earlier commit. In addition to its active links, keep
  // prepared styles and the underlying pages that a cancelled transition can restore.
  function pruneStyles() {
    invalidateOrder()
    if (lifetime.signal.aborted) return
    const needed = stylesheets.select(current.slotStyles.flat())
    function include(update: Update) {
      for (const { sheets } of update.styles.values()) {
        for (const sheet of sheets) needed.add(sheet)
      }
    }
    if (navigation) {
      for (const sheet of stylesheets.select(navigation.before.slotStyles.flat())) needed.add(sheet)
      include(navigation)
    }
    const previews: (readonly string[])[] = []
    for (const refresh of refreshes.values()) {
      include(refresh)
      if (!stylesheets.movable && refresh.preview) previews.push(refresh.preview.styles)
    }
    // Overlapping previews can settle in either order. Intermediate combinations may
    // need different positions of a shared URL than the current and staged pages.
    const rollbackPaths = previews.length > 1 ? new Set([...current.slotStyles, ...previews].flat()) : undefined
    stylesheets.prune(needed, rollbackPaths)
  }

  // The page retains the latest underlying slot values while incomplete refreshes are shown on top.
  function render() {
    if (lifetime.signal.aborted) return
    invalidateOrder()
    const revision = ++renderRevision
    const views = [...current.views]
    const styles = new Set<string>()
    for (let index = 0; index < views.length; index++) {
      const preview = refreshes.get(index)?.preview
      if (preview) views[index] = preview.view
      for (const path of preview?.styles ?? current.slotStyles[index]) styles.add(path)
    }
    // A newly mounted Suspense boundary can commit its empty fallback even in a transition.
    // Suspend the fallback itself so only the slot becoming ready can reveal the new layout.
    const content = composePage(views, current.layout, new Promise<never>(() => {}))
    // The layout can cancel an update and synchronously render the restored page.
    if (revision !== renderRevision || lifetime.signal.aborted) return
    if (current.title !== title) {
      title = current.title
      document.title = title
    }
    const target = stylesheets.stage(styles)
    const language = current.lang
    const page = styledPage(content, () => {
      // :lang() selectors change the cascade even when the stylesheet URLs are unchanged.
      if (language !== lang) {
        lang = language
        if (lang === null) document.documentElement.removeAttribute('lang')
        else document.documentElement.lang = lang
      }
      stylesheets.commit(target)
      pruneStyles()
    })
    startTransition(() => root.render(page))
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

  function orderWithSlot(index: number, paths: readonly string[]) {
    return current.slotStyles.map((existing, i) =>
      i === index ? { paths } : { paths: existing, preview: refreshes.get(i)?.preview?.styles })
  }

  async function receive(
    url: URL, slot: number | 'page', before: BrowserPage, signal: AbortSignal, update: Update,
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
    const prepared = stylesheets.prepare(metadata.slotStyles,
      slot === 'page' ? undefined : () => orderWithSlot(slot, metadata.slotStyles[0]))
    const deliveries = views.map(async (pending, i) => {
      const index = metadata.slots[i]
      const paths = metadata.slotStyles[i]
      const styles = prepared[i]
      update.styles.set(index, styles)
      let ready = styles.ready
      for (;;) {
        const delivery = Promise.all([pending, ready])
        // Even the first copy requested from metadata can become obsolete while it loads.
        const result = !stylesheets.movable && ready
          ? await Promise.race([delivery, new Promise<void>(resolve => orderWaiters.add(resolve))])
          : await delivery
        signal.throwIfAborted()
        if (!update.styles.has(index)) {
          await pending
          return
        }
        if (!stylesheets.movable) {
          const visible = slot === 'page' && !navigation?.shown ? [{ paths }] : orderWithSlot(index, paths)
          ready = styles.waitForOrder(visible)
          if (ready) continue
        }
        if (!result) continue
        update.styles.delete(index)
        accept(index, { view: result[0], styles: paths })
        return
      }
    })
    await waitForSignal(Promise.all([completed, ...deliveries]), signal)
  }

  async function navigate(destination: string | URL, { signal: caller }: { signal?: AbortSignal } = {}) {
    const url = target(destination, caller)
    navigation?.controller.abort()
    if (cancelRefreshes()) render()
    const before = current
    const controller = new AbortController()
    const operation: PageNavigation = { controller, before, styles: new Map(), shown: false }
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
      await receive(url, 'page', before, signal, operation, metadata => {
        const layout = options.layout({ path: metadata.page, url, clientEntry: metadata.clientEntry })
        signal.throwIfAborted()
        const page: BrowserPage = {
          url, path: metadata.page, layout,
          views: metadata.slots.map(() => null), slotStyles: metadata.slots.map(() => []),
          title: metadata.title ?? '', lang: metadata.lang ?? null,
        }
        if (!metadata.totalSlots) {
          operation.shown = true
          current = page
          render()
        }
        return (index, value) => {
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
      pruneStyles()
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
    const refresh: SlotRefresh = { controller, styles: new Map() }
    refreshes.set(index, refresh)
    const { signal, dispose } = createAbortScope([controller.signal, rootSignal, ...(caller ? [caller] : [])])
    const rollback = () => {
      if (refreshes.get(index) !== refresh) return
      refreshes.delete(index)
      if (refresh.preview) render()
    }
    signal.addEventListener('abort', rollback, { once: true })
    try {
      await receive(url, index, current, signal, refresh, () => (_index, value) => {
        refresh.preview = value
        render()
      })
      signal.throwIfAborted()
      // A single-slot response is validated before decoding and yields exactly one slot value.
      current = withSlot(current, index, refresh.preview!)
      navigation?.styles.get(index)?.skip()
      navigation?.styles.delete(index)
    } catch (error) {
      controller.abort(error)
      throw error
    } finally {
      signal.removeEventListener('abort', rollback)
      dispose()
      if (refreshes.get(index) === refresh) refreshes.delete(index)
      pruneStyles()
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
