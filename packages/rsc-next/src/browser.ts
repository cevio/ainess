import { createRscBrowserDecoder, createRscHttpFunctionTransport } from '@ainess/rsc/flight/browser'
import { createRscClientModuleLoader } from '@ainess/rsc/flight/modules'
import { restoreRscHtmlScripts } from '@ainess/rsc/html/browser'
import { createAbortScope, waitForSignal } from '@ainess/runtime'
import * as reactDomClient from 'react-dom/client'
import type { HydrationOptions, Root } from 'react-dom/client'
import type { RscNextBrowserBuild, RscNextFragment, RscNextNavigationFragment } from './types.js'

export interface RscNextHydrationOptions extends Pick<HydrationOptions, 'onRecoverableError'> {
  /** Resolve the browser index (defaults to a native import of the registered build URL). */
  readonly loadBuild?: (build: RscNextBrowserBuild) => unknown
}

async function attachIsland(caller: AbortSignal, attach: (signal: AbortSignal) => Promise<Root>): Promise<() => void> {
  caller.throwIfAborted()
  const lifetime = new AbortController()
  const { signal, dispose } = createAbortScope([caller, lifetime.signal])
  try {
    const root = await attach(signal)
    return () => {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      dispose()
      root.unmount()
    }
  } catch (error) {
    lifetime.abort(error)
    dispose()
    throw error
  }
}

async function decodeIsland(
  element: HTMLElement, { browserBuild, mode, actionPath }: Pick<RscNextFragment, 'browserBuild' | 'mode' | 'actionPath'>,
  stream: ReadableStream<Uint8Array>, signal: AbortSignal, options: RscNextHydrationOptions,
) {
  const load = createRscClientModuleLoader(browserBuild ? [{
    ...browserBuild,
    load: () => options.loadBuild
      ? options.loadBuild(browserBuild)
      : import(/* webpackIgnore: true */ new URL(browserBuild.url, element.ownerDocument.baseURI).href),
  }] : [])
  const decode = createRscBrowserDecoder(load, {
    mode, functions: actionPath ? { request: createRscHttpFunctionTransport(actionPath), signal } : undefined,
  })
  signal.throwIfAborted()
  const model = await waitForSignal(decode(stream), signal)
  signal.throwIfAborted()
  return model
}

/** This entry runs in the browser runtime used by independently built Ainess components. */
export function hydrateRscNextIsland(
  element: HTMLElement,
  fragment: Omit<RscNextFragment, 'html'>,
  caller: AbortSignal,
  options: RscNextHydrationOptions = {},
): Promise<() => void> {
  return attachIsland(caller, async signal => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.from(atob(fragment.flight), character => character.charCodeAt(0)))
        controller.close()
      },
    })
    const model = await decodeIsland(element, fragment, stream, signal, options)
    await restoreRscHtmlScripts(element, signal)
    signal.throwIfAborted()
    return reactDomClient.hydrateRoot(element, model, {
      identifierPrefix: fragment.id, onRecoverableError: options.onRecoverableError,
    })
  })
}

function recordFlight(source: ReadableStream<Uint8Array>) {
  const reader = source.getReader()
  const chunks: Uint8Array[] = []
  let pending: Promise<boolean> | undefined
  return {
    chunks,
    read: () => pending ??= reader.read().then(({ done, value }) => {
      if (done) {
        reader.releaseLock()
        return false
      }
      chunks.push(new Uint8Array(value))
      pending = undefined
      return true
    }, error => {
      reader.releaseLock()
      throw error
    }),
  }
}

const flights = new WeakMap<ReadableStream<Uint8Array>, ReturnType<typeof recordFlight>>()

/** Behind the Next router cache, each island reads the same bounded Flight from its beginning. */
function replayFlight(source: ReadableStream<Uint8Array>, signal: AbortSignal): ReadableStream<Uint8Array> {
  let flight = flights.get(source)
  if (!flight) flights.set(source, flight = recordFlight(source))
  const { chunks, read } = flight
  let index = 0
  let stopped = false
  let abort: () => void
  function stop() {
    stopped = true
    signal.removeEventListener('abort', abort)
  }
  return new ReadableStream({
    start(controller) {
      abort = () => {
        stop()
        controller.error(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
    },
    async pull(controller) {
      try {
        signal.throwIfAborted()
        if (index === chunks.length && !(await waitForSignal(read(), signal))) {
          if (!stopped) controller.close()
          stop()
          return
        }
        // Flight may expose views of its input as mutable typed-array props.
        if (!stopped) controller.enqueue(new Uint8Array(chunks[index++]))
      } catch (error) {
        stop()
        throw error
      }
    },
    cancel: stop,
  }, { highWaterMark: 0 })
}

/** Mounts a navigation model as soon as its Flight root is available. */
export function mountRscNextIsland(
  element: HTMLElement, fragment: RscNextNavigationFragment, caller: AbortSignal,
  options: RscNextHydrationOptions = {},
): Promise<() => void> {
  return attachIsland(caller, async signal => {
    const model = await decodeIsland(element, fragment, replayFlight(fragment.flight, signal), signal, options)
    signal.throwIfAborted()
    const root = reactDomClient.createRoot(element, {
      identifierPrefix: fragment.id, onRecoverableError: options.onRecoverableError,
    })
    root.render(model)
    return root
  })
}
