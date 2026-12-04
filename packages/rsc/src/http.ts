import { addAbortListener } from 'node:events'
import { createReadStream } from 'node:fs'
import { extname, resolve } from 'node:path'
import { Readable } from 'node:stream'
import type { HttpRouteMiddleware } from '@ainess/http'
import { bindHttpResponseSignal, getHttpRequestSignal } from '@ainess/http/request-signal'
import { isAbortFromSignal, waitForSignal } from '@ainess/runtime/abort'
import { mediaType, rscFlightMediaType, rscFunctionReferenceHeader } from './flight/function-request.js'
import { isRscFunctionError, parseRscFunctionReference } from './functions.js'
import type { RscFunctionInvoker, RscFunctionTarget } from './functions.js'
import type { RscManifest } from './manifest.js'
import type { RscRenderer, RscRenderRequest, RscRenderStream } from './renderer.js'

type HttpRscRequest = Parameters<HttpRouteMiddleware>[0]

export function createRscFlightHandler<Input, RequestContext>(
  renderer: RscRenderer<Input, RequestContext>,
  resolveRequest: (request: HttpRscRequest) =>
    RscRenderRequest<Input, RequestContext> | Promise<RscRenderRequest<Input, RequestContext>>,
): HttpRouteMiddleware {
  return async (request) => {
    const httpSignal = getHttpRequestSignal()
    let signal = httpSignal
    try {
      signal?.throwIfAborted()
      const input = await waitForSignal(Promise.resolve(resolveRequest(request)), httpSignal)
      signal = httpSignal && input.signal ? AbortSignal.any([httpSignal, input.signal]) : httpSignal ?? input.signal
      signal?.throwIfAborted()
      const { response } = await openHttpFlight(request, renderer.render({ ...input, signal }), signal)
      response.send()
    } catch (error) {
      if (!isAbortFromSignal(error, signal)) throw error
    }
  }
}

export interface RscFunctionHandlerOptions<RequestContext> {
  readonly authorize: (request: HttpRscRequest, target: RscFunctionTarget) => RequestContext | Promise<RequestContext>
  readonly maxRequestBytes?: number
  readonly signal?: AbortSignal
}

export function createRscFunctionHandler<RequestContext>(
  invoker: RscFunctionInvoker<RequestContext>,
  { authorize, maxRequestBytes = 64 * 1024, signal: owner }: RscFunctionHandlerOptions<RequestContext>,
): HttpRouteMiddleware {
  if (typeof authorize !== 'function') throw new TypeError('RSC function handler requires an authorization hook')
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes <= 0) {
    throw new TypeError('RSC function request size limit must be a positive safe integer')
  }
  return async (request) => {
    if (request.method !== 'POST') {
      request.set('Allow', 'POST')
      request.status = 405
      return
    }

    let target: RscFunctionTarget
    try {
      target = parseRscFunctionReference(request.get(rscFunctionReferenceHeader))
    } catch {
      return request.throw(400, 'Invalid RSC server function reference')
    }
    const caller = getHttpRequestSignal()
    const signal = caller && owner ? AbortSignal.any([caller, owner]) : caller ?? owner
    let context: RequestContext
    try {
      signal?.throwIfAborted()
      context = await waitForSignal(Promise.resolve(authorize(request, target)), signal)
    } catch (error) {
      if (isAbortFromSignal(error, signal)) return
      throw error
    }
    if (signal?.aborted || request.res.destroyed) return

    const contentType = request.get('Content-Type')
    const type = mediaType(contentType)
    if (type !== 'text/plain' && type !== 'multipart/form-data') {
      return request.throw(415, 'Expected React Server Function arguments')
    }
    const limitMessage = `RSC function request must fit in ${maxRequestBytes} bytes`
    if (Number(request.get('Content-Length')) > maxRequestBytes) return request.throw(413, limitMessage)

    let overLimit = false
    const body = (async function* () {
      const input = request.req
      const subscription = signal && addAbortListener(signal, () => {
        // An incomplete native body read is still waiting for the client to send bytes.
        if (!input.complete) input.destroy()
      })
      try {
        let size = 0
        for await (const chunk of input.iterator({ destroyOnReturn: false })) {
          signal?.throwIfAborted()
          const bytes = chunk as Uint8Array
          size += bytes.byteLength
          if (size > maxRequestBytes) {
            overLimit = true
            return request.throw(413, limitMessage)
          }
          yield bytes
        }
      } finally {
        subscription?.[Symbol.dispose]()
      }
    })()

    let response: ReturnType<typeof attachFlight> | undefined
    try {
      const opening = invoker.invoke({ target, contentType, body, context, signal })
      const { rendered, response: attached } = await openHttpFlight(request, opening, signal)
      response = attached
      if (signal?.aborted || request.res.destroyed) return
      const iterator = rendered.flight[Symbol.asyncIterator]()
      // Wait for a byte or EOF before losing the ability to map a dispatch error to HTTP status.
      let first: IteratorResult<Uint8Array>
      do {
        first = await waitForSignal(iterator.next(), signal)
        if (signal?.aborted || request.res.destroyed) return
      } while (!first.done && first.value.byteLength === 0)
      request.set('Cache-Control', 'no-store')
      response.send(forwardFlight(first, iterator))
    } catch (error) {
      response?.releaseAfterFailure()
      if (isAbortFromSignal(error, signal)) return
      if (overLimit) return request.throw(413, limitMessage)
      if (isRscFunctionError(error)) {
        return error.code === 'INVALID_ARGUMENTS'
          ? request.throw(400, 'Invalid RSC function arguments')
          : request.throw(404, 'RSC function not found')
      }
      throw error
    }
  }
}

async function* forwardFlight(first: IteratorResult<Uint8Array>, source: AsyncIterator<Uint8Array>) {
  for (let item = first; !item.done; item = await source.next()) yield item.value
}

function openHttpFlight(request: HttpRscRequest, opening: Promise<RscRenderStream>, signal?: AbortSignal) {
  // Register cleanup even if the HTTP request stops waiting before the provider returns a stream.
  const attached = opening.then(rendered => ({ rendered, response: attachFlight(request, rendered, signal) }))
  return waitForSignal(attached, signal)
}

function attachFlight(request: HttpRscRequest, rendered: RscRenderStream, signal?: AbortSignal) {
  let body: Readable | undefined
  let released = false
  const release = () => close(false)
  function close(preserveFailure: boolean) {
    if (released) return
    released = true
    subscription?.[Symbol.dispose]()
    request.res.off('finish', release)
    request.res.off('close', release)
    body?.off('close', release)
    void Promise.resolve().then(() => rendered.close()).catch((error: unknown) => {
      const failure = error instanceof Error ? error : new Error('RSC stream cleanup failed', { cause: error })
      if (preserveFailure) request.app.emit('error', failure, request)
      else request.onerror(failure)
    })
  }
  const subscription = signal && addAbortListener(signal, release)
  request.res.once('finish', release)
  request.res.once('close', release)

  if (signal?.aborted || request.res.destroyed) release()
  return {
    releaseAfterFailure: () => close(true),
    send(flight = rendered.flight) {
      if (released) return
      body = Readable.from(flight, { objectMode: false, signal })
      if (signal) bindHttpResponseSignal(body, signal)
      body.once('close', release)
      request.type = rscFlightMediaType
      request.body = body
    },
  }
}

/** Mount under a URL containing the immutable build identity with a terminal `/*` route parameter. */
export function createRscAssetHandler(directory: string, manifest: RscManifest): HttpRouteMiddleware {
  const root = resolve(directory)
  const assets = new Map(manifest.files.filter((file) => file.public).map((file) => [file.path, file]))
  const styles = new Set(manifest.styles)
  return (request) => {
    const path = request.params['*']
    const file = path && assets.get(path)
    if (!file) return request.throw(404)

    if (!request.response.get('Cache-Control')) {
      request.set('Cache-Control', 'public, max-age=31536000, immutable')
    }
    request.status = 200
    request.type = styles.has(file.path) ? 'text/css' : extname(file.path) || 'application/octet-stream'
    if (request.method !== 'HEAD') request.body = createReadStream(resolve(root, file.path))
    request.length = file.size
  }
}
