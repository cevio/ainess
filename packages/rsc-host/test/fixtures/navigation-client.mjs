import { hydrateRscHostPage } from '@ainess/rsc-host/browser'
import { encodeRscNavigation } from '../../dist/navigation-stream.js'
import { rscNavigationMediaType, rscSlotHeader } from '../../dist/navigation-shape.js'

/** @type {Map<string, { ready: Promise<Error | undefined>, release(reason?: Error): void, enter(): void }>} */
const paused = new Map()
/**
 * @param {string} label
 * @param {'page' | 'refresh'} request
 * @param {number} slot
 * @param {'first' | 'tail'} [phase]
 */
export function pause(label, request, slot, phase = 'tail') {
  /** @type {(reason?: Error) => void} */
  let release = () => {}
  /** @type {Promise<Error | undefined>} */
  const ready = new Promise(resolve => { release = resolve })
  let enter = () => {}
  const entered = new Promise(resolve => { enter = () => resolve(undefined) })
  paused.set(JSON.stringify([label, request, slot, phase]), { ready, release, enter })
  return Object.assign(release, { entered })
}

/** @type {string[]} */
export const errors = []
/** @type {string[]} */
export const requests = []
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input, location.href)
  const label = url.searchParams.get('id') ?? 'default'
  const signal = init?.signal ?? new AbortController().signal
  const selected = new Headers(init?.headers).get(rscSlotHeader)
  requests.push(`${url.pathname}${url.search}:${selected ?? 'page'}`)
  const cascade = url.pathname === '/cascade'
  const groups = url.searchParams.get('styles')?.split(',')
  const totalSlots = groups?.length ?? (url.pathname === '/empty' ? 0 : cascade ? 1 : 2)
  const slots = selected === null ? Array.from({ length: totalSlots }, (_, index) => index) : [Number(selected)]
  const kind = selected === null ? 'page' : 'refresh'
  const view = selected === null ? label : label + '-updated'
  const reverse = url.searchParams.has('reverse')
  /** @param {number} slot @param {'first' | 'tail'} phase */
  const takeGate = (slot, phase) => {
    const key = JSON.stringify([label, kind, slot, phase])
    const gate = paused.get(key)
    paused.delete(key)
    return gate
  }
  const metadata = {
    mode: /** @type {const} */ ('development'), title: label, page: url.pathname, clientEntry: '/browser.js',
    lang: 'en', builds: [], slots, totalSlots,
    slotStyles: slots.map(index => {
      if (groups) return [...groups[index]].map(name => `/${name}.css`)
      if (cascade) return reverse ? ['/b-0.css', '/a-0.css'] : ['/a-0.css', '/b-0.css']
      if (url.pathname === '/shared-order') {
        if (index === 1) return ['/b-0.css', '/a-0.css']
        return selected === null ? ['/a-0.css'] : []
      }
      if (url.pathname === '/plain') return []
      const style = `/${view}-${reverse ? 1 - index : index}.css`
      return url.pathname === '/form' ? ['/shared.css', style] : [style]
    }),
  }
  const stream = encodeRscNavigation(metadata, slots.map(index => {
    const first = takeGate(index, 'first')
    const tail = takeGate(index, 'tail')
    const model = url.pathname === '/form' && index === 1
      ? ['$', 'input', null, { defaultValue: view }]
      : `${reverse && !cascade ? 'reverse' : view}-${index}`
    return async () => ({
      flight: (async function* () {
        first?.enter()
        const openingError = await first?.ready
        if (openingError) throw openingError
        yield new TextEncoder().encode(`0:${JSON.stringify(model)}\n`)
        tail?.enter()
        const closingError = await tail?.ready
        if (closingError) throw closingError
      })(),
      async close() { first?.release(); tail?.release() },
    })
  }), signal)
  const iterator = stream[Symbol.asyncIterator]()
  return new Response(new ReadableStream({
    async pull(controller) {
      const item = await iterator.next()
      if (item.done) controller.close()
      else controller.enqueue(item.value)
    },
    async cancel() { await iterator.return?.() },
  }), { headers: { 'content-type': rscNavigationMediaType } })
}

export const lifetime = new AbortController()
/** @type {{
 * select?: (page: import('@ainess/rsc-host/browser').RscHostNavigationPage) => void,
 * compose?: (page: import('@ainess/rsc-host/browser').RscHostNavigationPage, value: unknown) => void,
 * }} */
export const layoutHooks = {}
export const root = await hydrateRscHostPage({
  onRecoverableError: error => errors.push(String(error)), signal: lifetime.signal,
  resolveLayout(page) {
    layoutHooks.select?.(page)
    return views => {
      if (location.search === '?cancel-layout') lifetime.abort(new Error('Layout changed before hydration'))
      const first = /** @type {import('react').ReactElement<{ children: unknown }> | undefined} */ (views[0])
      layoutHooks.compose?.(page, first?.props.children)
      return views
    }
  },
})
if (location.search === '?immediate') await root.navigate('/target?id=fast')

/** @param {string} text */
export async function visible(text) {
  const element = document.getElementById('ainess-rsc-root')
  if (!element) throw new Error('Missing root')
  const deadline = performance.now() + 3000
  while (element.textContent !== text) {
    if (performance.now() >= deadline) throw new Error(`Expected "${text}", found "${element.textContent}"`)
    await new Promise(resolve => requestAnimationFrame(resolve))
  }
}

/** @param {Promise<void>} update */
export function result(update) {
  return update.then(() => 'ok', error => String(error))
}

export function styles() {
  return [...document.head.querySelectorAll('link[rel="stylesheet"]')].map(link => link.getAttribute('href')).sort()
}
