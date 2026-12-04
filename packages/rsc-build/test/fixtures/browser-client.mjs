import { createElement, useEffect } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { createRscBrowserDecoder, createRscHttpFunctionTransport } from '@ainess/rsc/flight/browser'
import { createRscClientModuleLoader } from '@ainess/rsc/flight/modules'

export { createRscHttpFunctionTransport }

const root = document.getElementById('root')
const initial = document.getElementById('initial-flight')
if (!root || !initial?.textContent) throw new Error('Missing initial Flight')

/**
 * @type {{
 *   builds: { moduleId: string, buildId: string, browser: string }[],
 *   streams: string[],
 *   mode: import('@ainess/rsc/flight/browser').RscFlightMode,
 * }}
 */
const { builds, streams, mode } = JSON.parse(initial.textContent)
const decode = createRscBrowserDecoder(createRscClientModuleLoader(builds.map(build => ({
  ...build,
  load: () => import(build.browser),
}))), { mode, functions: { request: createRscHttpFunctionTransport('/actions') } })

const views = await Promise.all(streams.map(stream => decode(new ReadableStream({
  start(controller) {
    controller.enqueue(Uint8Array.from(atob(stream), character => character.charCodeAt(0)))
    controller.close()
  },
}))))

function Page() {
  useEffect(() => { document.documentElement.dataset.rscHydrated = 'true' }, [])
  return createElement('main', null, ...views)
}

hydrateRoot(root, createElement(Page), { onRecoverableError(error) { console.error(error) } })
