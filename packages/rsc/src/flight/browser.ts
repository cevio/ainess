import { waitForSignal } from '@ainess/runtime'
import type { ReactNode } from 'react'
import { createDecoder } from './generated-browser.js'
import { mediaType, rscFlightMediaType, rscFunctionReferenceHeader } from './function-request.js'
import { cacheModuleLoader, type RscClientModuleLoader, type RscFlightMode } from './loader.js'

export type { RscClientModuleLoader, RscFlightMode } from './loader.js'

export interface RscBrowserFunctionRequest {
  readonly reference: string
  readonly body: string | FormData
  readonly signal?: AbortSignal
}

export type RscBrowserFunctionTransport = (request: RscBrowserFunctionRequest) => Promise<ReadableStream<Uint8Array>>

export interface RscBrowserDecoderOptions {
  readonly mode?: RscFlightMode
  readonly functions?: { readonly request: RscBrowserFunctionTransport; readonly signal?: AbortSignal }
}

export interface RscHttpFunctionTransportOptions extends Pick<RequestInit, 'headers' | 'credentials'> {
  readonly fetch?: typeof globalThis.fetch
}

export function createRscHttpFunctionTransport(
  endpoint: string | URL | ((reference: string) => string | URL),
  { fetch: fetchAction = globalThis.fetch, headers: optionsHeaders, credentials }: RscHttpFunctionTransportOptions = {},
): RscBrowserFunctionTransport {
  return async ({ reference, body, signal }) => {
    signal?.throwIfAborted()
    const headers = new Headers(optionsHeaders)
    // Fetch selects the content type, including the multipart boundary for FormData.
    headers.delete('Content-Type')
    headers.set(rscFunctionReferenceHeader, reference)
    headers.set('Accept', rscFlightMediaType)
    const url = typeof endpoint === 'function' ? endpoint(reference) : endpoint
    const fetching = fetchAction(url, { method: 'POST', headers, body, signal, credentials, redirect: 'error' })
    const response = signal ? await waitForSignal(fetching.then(result => {
      if (signal.aborted) {
        void result.body?.cancel(signal.reason).catch(() => {})
        signal.throwIfAborted()
      }
      return result
    }), signal) : await fetching
    const type = mediaType(response.headers.get('Content-Type') ?? '')
    if (!response.ok || !response.body || type !== rscFlightMediaType) {
      void response.body?.cancel().catch(() => {})
      throw new Error(`Expected RSC function Flight response (HTTP ${response.status})`)
    }
    return response.body
  }
}

export function createRscBrowserDecoder(
  loadModule: RscClientModuleLoader,
  { mode = 'production', functions }: RscBrowserDecoderOptions = {},
): (flight: ReadableStream<Uint8Array>) => PromiseLike<ReactNode> {
  const decoder = createDecoder(cacheModuleLoader(loadModule), mode)
  const options = functions && {
    async callServer(reference: string, args: unknown[]) {
      const { signal, request } = functions
      signal?.throwIfAborted()
      const body = await decoder.encodeReply(args, { signal })
      // React can resolve encoding with partial data when the signal is aborted.
      signal?.throwIfAborted()
      const response = await request({ reference, body, signal })
      if (signal?.aborted) {
        void response.cancel(signal.reason).catch(() => {})
        signal.throwIfAborted()
      }
      return decode(response)
    },
  }
  function decode(flight: ReadableStream<Uint8Array>): PromiseLike<ReactNode> {
    const reader = flight.getReader()
    async function read() {
      try {
        const item = await reader.read()
        if (item.done) reader.releaseLock()
        return item
      } catch (error) {
        reader.releaseLock()
        throw error
      }
    }
    const model = decoder.createFromReadableStream({ getReader: () => ({ read }) }, options)
    // React can reject the model while the HTTP response is still producing bytes.
    model.then(undefined, reason => {
      void reader.cancel(reason).catch(() => {})
      reader.releaseLock()
    })
    return model
  }
  return decode
}
