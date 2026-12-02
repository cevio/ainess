import { addAbortListener } from 'node:events'
import { createReadStream } from 'node:fs'
import { extname, resolve } from 'node:path'
import { Readable } from 'node:stream'
import type { HttpRouteMiddleware } from '@ainess/http'
import { getHttpRequestSignal } from '@ainess/http/request-signal'
import { mediaType, rscFlightMediaType, rscFunctionReferenceHeader } from './flight/function-request.js'
import { parseRscFunctionReference, RscFunctionError } from './functions.js'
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
    const input = await resolveRequest(request)
    const httpSignal = getHttpRequestSignal()
    const signal = httpSignal && input.signal ? AbortSignal.any([httpSignal, input.signal]) : httpSignal ?? input.signal
    const rendered = await renderer.render({ ...input, signal })
    attachFlight(request, rendered, signal).send()
  }
}

export interface RscFunctionHandlerOptions<RequestContext> {
  readonly authorize: (request: HttpRscRequest, target: RscFunctionTarget) => RequestContext | Promise<RequestContext>
  readonly maxRequestBytes?: number
}

export function createRscFunctionHandler<RequestContext>(
  invoker: RscFunctionInvoker<RequestContext>,
  { authorize, maxRequestBytes = 64 * 1024 }: RscFunctionHandlerOptions<RequestContext>,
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
    const signal = getHttpRequestSignal()
    signal?.throwIfAborted()
    const context = await authorize(request, target)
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
      let size = 0
      for await (const chunk of request.req.iterator({ destroyOnReturn: false })) {
        signal?.throwIfAborted()
        const bytes = chunk as Uint8Array
        size += bytes.byteLength
        if (size > maxRequestBytes) {
          overLimit = true
          return request.throw(413, limitMessage)
        }
        yield bytes
      }
    })()

    let response: ReturnType<typeof attachFlight> | undefined
    try {
      const rendered = await invoker.invoke({ target, contentType, body, context, signal })
      response = attachFlight(request, rendered, signal)
      if (signal?.aborted || request.res.destroyed) return
      const iterator = rendered.flight[Symbol.asyncIterator]()
      // An invoker may report its initial transport status on its first read.
      const first = await iterator.next()
      if (signal?.aborted || request.res.destroyed) return
      request.set('Cache-Control', 'no-store')
      response.send(forwardFlight(first, iterator))
    } catch (error) {
      response?.release()
      if (signal?.aborted || request.res.destroyed) return
      if (overLimit) return request.throw(413, limitMessage)
      if (error instanceof RscFunctionError) {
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

function attachFlight(request: HttpRscRequest, rendered: RscRenderStream, signal?: AbortSignal) {
  let body: Readable | undefined
  let released = false
  const release = () => {
    if (released) return
    released = true
    subscription?.[Symbol.dispose]()
    request.res.off('finish', release)
    request.res.off('close', release)
    body?.off('close', release)
    void rendered.close().catch((error: unknown) => {
      request.onerror(error instanceof Error ? error : new Error('RSC stream cleanup failed', { cause: error }))
    })
  }
  const subscription = signal && addAbortListener(signal, release)
  request.res.once('finish', release)
  request.res.once('close', release)

  if (signal?.aborted || request.res.destroyed) release()
  return {
    release,
    send(flight = rendered.flight) {
      if (released) return
      body = Readable.from(flight, { objectMode: false, signal })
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
