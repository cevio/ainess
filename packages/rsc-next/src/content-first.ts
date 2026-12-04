import type { OutgoingHttpHeader, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import { PassThrough, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isUint8Array } from 'node:util/types'
import {
  constants, createBrotliCompress, createBrotliDecompress, createDeflate, createGunzip, createGzip, createInflate,
} from 'node:zlib'
import type { HttpHandler, HttpPrepare } from '@ainess/http'
import { prepareRscHtmlScripts, type RscHtmlScriptOptions, type RscHtmlScripts } from '@ainess/rsc/html'
import { nextNavigationRequest } from './request.js'

export type RscNextContentFirstOptions = RscHtmlScriptOptions

const representationHeaders = new Set([
  'content-length', 'etag', 'last-modified', 'content-md5', 'digest', 'content-digest', 'repr-digest',
])
const emptyChunk = Buffer.alloc(0)

type HeadHeaders = OutgoingHttpHeaders | OutgoingHttpHeader[]
type TrailerHeaders = Parameters<ServerResponse['addTrailers']>[0]

function headValues(headers: HeadHeaders | undefined, name: string): OutgoingHttpHeader[] {
  if (Array.isArray(headers)) {
    const values = []
    for (let index = 0; index < headers.length; index += 2) {
      if (String(headers[index]).toLowerCase() === name) values.push(headers[index + 1])
    }
    return values
  }
  return Object.entries(headers ?? {}).flatMap(([key, value]) => key.toLowerCase() === name && value !== undefined
    ? [value] : [])
}

function filterHead(headers: HeadHeaders | undefined): HeadHeaders | undefined {
  const retained = (name: string) => name !== 'trailer' && !representationHeaders.has(name)
  if (Array.isArray(headers)) {
    return headers.filter((_, index) => retained(String(headers[index - index % 2]).toLowerCase()))
  }
  return headers && Object.fromEntries(Object.entries(headers).filter(([name]) => retained(name.toLowerCase())))
}

function filterTrailers(headers: TrailerHeaders): TrailerHeaders {
  const retained = ([name]: [string, unknown]) => !representationHeaders.has(name.toLowerCase())
  return Array.isArray(headers) ? headers.filter(retained) : Object.fromEntries(Object.entries(headers).filter(retained))
}

function canOrderHtml(status: number, contentType: OutgoingHttpHeader | undefined): boolean {
  return status >= 200 && status !== 204 && status !== 205 && status !== 206 && status !== 304
    && /^text\/html(?:\s*;|\s*$)/i.test(String(contentType))
}

function compression(encoding: string) {
  const flush = constants.Z_SYNC_FLUSH
  switch (encoding) {
    case '':
    case 'identity': return {}
    case 'gzip': return { decode: createGunzip(), encode: createGzip({ flush }) }
    case 'br': return { decode: createBrotliDecompress(), encode: createBrotliCompress({
      flush: constants.BROTLI_OPERATION_FLUSH,
    }) }
    case 'deflate': return { decode: createInflate(), encode: createDeflate({ flush }) }
    default: throw new TypeError(`Cannot reorder Next HTML encoded as ${encoding}`)
  }
}

function attachResponse(
  response: ServerResponse, method: string | undefined, scripts: RscHtmlScripts,
) {
  const writeHead = response.writeHead.bind(response)
  const write = response.write.bind(response)
  const end = response.end.bind(response)
  const addTrailers = response.addTrailers.bind(response)
  let input: PassThrough | undefined
  let firstEndCallback: ((error?: Error | null) => void) | undefined
  let pendingEndCalls: (() => void)[] | undefined
  let pendingTrailers: TrailerHeaders | undefined
  let orderingHtml = false

  function afterNativeEnd(call: () => void) {
    (pendingEndCalls ??= []).push(call)
  }

  function runEndCalls() {
    const calls = pendingEndCalls
    pendingEndCalls = undefined
    for (const call of calls ?? []) call()
  }

  response.addTrailers = headers => {
    addTrailers(orderingHtml ? filterTrailers(headers) : headers)
    if (!response.headersSent) pendingTrailers = structuredClone(headers)
  }

  function start(headers: HeadHeaders | undefined, contentType: OutgoingHttpHeader | undefined) {
    const charset = /;\s*charset\s*=\s*"?([^;"\s]+)/i.exec(String(contentType))?.[1].toLowerCase()
    if (charset && charset !== 'utf-8' && charset !== 'utf8') {
      throw new TypeError(`Cannot reorder Next HTML using charset ${charset}`)
    }
    const encoding = headValues(headers, 'content-encoding').at(-1) ?? response.getHeader('content-encoding') ?? ''
    const { decode, encode } = compression(String(encoding).trim().toLowerCase())
    const html = scripts.createOrderTransform({ preserveScriptPositions: true })
    const source = new PassThrough()
    input = source
    Object.defineProperties(response, {
      writableEnded: { configurable: true, get: () => source.writableEnded },
      writableNeedDrain: { configurable: true, get: () => source.writableNeedDrain },
    })
    // Upstream writes to the transformer. A drain on the socket only concerns the output below,
    // which already waits for each raw write's callback.
    const emit = response.emit.bind(response)
    response.emit = (event: string | symbol, ...args: unknown[]) => event !== 'drain' && emit(event, ...args)
    source.on('drain', () => emit('drain'))
    const output = new Writable({
      write(chunk, _encoding, callback) { write(chunk, callback) },
      final(callback) {
        end(function (this: ServerResponse, ...args: [error?: Error | null]) {
          const onEnd = firstEndCallback
          firstEndCallback = undefined
          try { onEnd?.apply(this, args) } finally { callback(args[0]) }
        })
        runEndCalls()
      },
    })
    const close = () => {
      // The input may already be fully consumed while a compressor is still filling the socket.
      if (!output.writableFinished) output.destroy(new Error('HTTP client closed the Next HTML response'))
    }
    response.once('close', close)
    const forwarding = decode && encode ? pipeline(source, decode, html, encode, output) : pipeline(source, html, output)
    void forwarding.catch(error => {
      response.destroy(error)
      // A conversion or socket failure can precede the native end that normally owns this callback.
      const onEnd = firstEndCallback
      firstEndCallback = undefined
      if (onEnd) process.nextTick(() => onEnd.call(response, error as Error))
    }).finally(() => {
      response.off('close', close)
      runEndCalls()
    })
  }

  function orderHead(headers: HeadHeaders | undefined, contentType: OutgoingHttpHeader | undefined) {
    if (method !== 'HEAD') start(headers, contentType)
    orderingHtml = true
    const trailers = headValues(headers, 'trailer')
    if (!trailers.length) trailers.push(response.getHeader('trailer') ?? '')
    const retained = trailers.join(',').split(',').map(name => name.trim())
      .filter(name => name && !representationHeaders.has(name.toLowerCase()))
    for (const name of representationHeaders) response.removeHeader(name)
    response.removeHeader('trailer')
    if (retained.length && method !== 'HEAD') response.setHeader('trailer', retained.join(', '))
    if (pendingTrailers) addTrailers(filterTrailers(pendingTrailers))
  }

  const handleWriteHead = ((status, reason?: string | HeadHeaders, explicit?: HeadHeaders) => {
    const headers = typeof reason === 'string' ? explicit : reason ?? explicit
    let outgoing = headers
    if (!response.headersSent) {
      const contentType = headValues(headers, 'content-type').at(-1) ?? response.getHeader('content-type')
      if (canOrderHtml(status, contentType)) {
        orderHead(headers, contentType)
        outgoing = filterHead(headers)
      }
      pendingTrailers = undefined
    }
    return typeof reason === 'string' ? writeHead(status, reason, outgoing) : writeHead(status, outgoing)
  }) as ServerResponse['writeHead']
  response.writeHead = handleWriteHead

  function commitHtmlHeaders() {
    if (response.headersSent) return
    const { statusCode, statusMessage } = response
    const contentType = response.getHeader('content-type')
    if (!canOrderHtml(statusCode, contentType)) return
    if (response.writeHead !== handleWriteHead) {
      // A wrapper may change the status or outgoing headers before delegating.
      response.writeHead(statusCode, statusMessage)
      return
    }
    orderHead(undefined, contentType)
    pendingTrailers = undefined
    writeHead(statusCode, statusMessage)
  }

  response.write = ((...args: unknown[]) => {
    commitHtmlHeaders()
    if (!input || response.finished || response.destroyed) return Reflect.apply(write, response, args) as boolean
    if (!input.writableEnded) return Reflect.apply(input.write, input, args) as boolean
    // Let Node validate invalid chunks synchronously. Valid late writes need only their callback:
    // the native response reports the error after its first representation has been queued.
    if (typeof args[0] !== 'string' && !isUint8Array(args[0])) return Reflect.apply(write, response, args) as boolean
    const callback = args.find(arg => typeof arg === 'function') as (() => void) | undefined
    afterNativeEnd(() => { write(emptyChunk, callback) })
    return false
  }) as ServerResponse['write']

  response.end = ((...args: unknown[]) => {
    commitHtmlHeaders()
    if (!input || response.finished || response.destroyed) return Reflect.apply(end, response, args) as ServerResponse
    const callback = args.find(arg => typeof arg === 'function') as (() => void) | undefined
    if (input.writableEnded) {
      if (args[0] && typeof args[0] !== 'function') afterNativeEnd(() => { end(emptyChunk, callback) })
      else if (callback) afterNativeEnd(() => { end(callback) })
    } else {
      firstEndCallback = callback
      Reflect.apply(input.end, input, args.filter(arg => typeof arg !== 'function'))
      // Native end releases all corks. Output writes need the socket before they can reach that end.
      for (let corks = response.writableCorked; corks > 0; corks--) response.uncork()
    }
    return response
  }) as ServerResponse['end']
}

/** Orders HTML on the existing HTTP listener, including the native Next script tags. */
export function withRscNextContentFirst(prepare: HttpPrepare, options: RscNextContentFirstOptions = {}): HttpPrepare {
  const scripts = prepareRscHtmlScripts(options)
  return async (...args) => {
    const prepared = await prepare(...args)
    const installed = new WeakSet<ServerResponse>()
    const wrap = (handle: HttpHandler): HttpHandler => (request, response) => {
      if (!installed.has(response)) {
        installed.add(response)
        attachResponse(response, request.method, scripts)
      }
      const navigation = request.method === 'GET' && request.headers.rsc === '1'
      return nextNavigationRequest.run(navigation, () => handle.call(prepared, request, response))
    }
    return {
      handle: wrap(prepared.handle),
      onRouteMiss: prepared.onRouteMiss && wrap(prepared.onRouteMiss),
      onUpgrade: prepared.onUpgrade?.bind(prepared),
      dispose: prepared.dispose?.bind(prepared),
    }
  }
}
