import { addAbortListener } from 'node:events'
import type { MicroClient, MicroStreamOptions } from '@ainess/micro'
import { rpcPayloadLimit, RpcError, RpcMode, type ByteStream, type RpcMethod } from '@ainess/rpc'
import { isRscFunctionError, RscFunctionError, type RscFunctionInvoker, type RscFunctionRequest } from './functions.js'
import { isRscIdentifier } from './manifest.js'
import { isRscRenderError, type RscRenderer, type RscRenderRequest, type RscRenderStream } from './renderer.js'

const defaultMethod = 'rsc.render'
const defaultFunctionMethod = 'rsc.invoke'
const wireVersion = 1
const frameLimit = rpcPayloadLimit()
const utf8 = new TextDecoder('utf-8', { fatal: true })

export interface RscRpcMethodOptions {
  readonly method?: string
}

export interface MicroRscRendererOptions extends RscRpcMethodOptions,
  Pick<MicroStreamOptions, 'timeoutMs' | 'firstResponseTimeoutMs' | 'readIdleTimeoutMs'> {
  readonly service: string
}

export type MicroRscFunctionInvokerOptions = MicroRscRendererOptions

function encodeEnvelope(envelope: object, limit: number): Uint8Array {
  let json: string
  try {
    json = JSON.stringify(envelope,
      function (this: Record<string, unknown>, key: string, value: unknown) {
        const original: unknown = Object.getOwnPropertyDescriptor(this, key)?.value
        if (!Object.is(original, value)) throw new TypeError('Custom JSON serialization is unsupported')
        if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
        if (typeof value === 'number' && Number.isFinite(value)) return value
        if (typeof value === 'object') {
          const prototype: object | null = Object.getPrototypeOf(value)
          if (Array.isArray(value) || prototype === Object.prototype || prototype === null) return value
        }
        throw new TypeError('Micro RSC input and context must contain only JSON values')
      })
  } catch (cause) {
    throw new RpcError('INVALID_ARGUMENT', 'Micro RSC input and context must contain only JSON values', { cause })
  }
  if (Buffer.byteLength(json) > limit) {
    throw new RpcError('INVALID_ARGUMENT', `Micro RSC request must fit in ${limit} bytes`)
  }
  return Buffer.from(json, 'utf8')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeEnvelope(bytes: Uint8Array, limit: number) {
  if (bytes.byteLength > limit) throw new RpcError('INVALID_ARGUMENT', `Micro RSC request must fit in ${limit} bytes`)
  let value: unknown
  try {
    value = JSON.parse(utf8.decode(bytes), (_key, parsed: unknown) => {
      if (typeof parsed === 'number' && !Number.isFinite(parsed)) throw new TypeError('Expected a finite JSON number')
      return parsed
    })
  } catch (cause) {
    throw new RpcError('INVALID_ARGUMENT', 'Expected a UTF-8 JSON Micro RSC request', { cause })
  }
  if (!isRecord(value) || value.version !== wireVersion || !isRecord(value.target)
    || !Object.hasOwn(value, 'context')) {
    throw new RpcError('INVALID_ARGUMENT', 'Invalid Micro RSC request envelope')
  }
  const { moduleId, buildId } = value.target
  if (!isRscIdentifier(moduleId) || !isRscIdentifier(buildId)) {
    throw new RpcError('INVALID_ARGUMENT', 'Invalid Micro RSC target identifiers')
  }
  return { envelope: value, target: value.target, moduleId, buildId }
}

function decodeRequest(bytes: Uint8Array, limit: number): RscRenderRequest {
  const { envelope, target: { entryId }, moduleId, buildId } = decodeEnvelope(bytes, limit)
  if (!Object.hasOwn(envelope, 'input')) throw new RpcError('INVALID_ARGUMENT', 'Invalid Micro RSC request envelope')
  if (!isRscIdentifier(entryId)) throw new RpcError('INVALID_ARGUMENT', 'Invalid Micro RSC target identifiers')
  const { input, context, identifierPrefix } = envelope
  if (identifierPrefix !== undefined && typeof identifierPrefix !== 'string') {
    throw new RpcError('INVALID_ARGUMENT', 'RSC identifierPrefix must be a string')
  }
  return {
    target: { moduleId, buildId, entryId }, input, context, ...(identifierPrefix !== undefined && { identifierPrefix }),
  }
}

function decodeFunctionRequest(bytes: Uint8Array, limit: number): Omit<RscFunctionRequest, 'body' | 'signal'> {
  const { envelope, target: { functionId }, moduleId, buildId } = decodeEnvelope(bytes, limit)
  const { contentType, context } = envelope
  if (typeof contentType !== 'string' || !contentType) {
    throw new RpcError('INVALID_ARGUMENT', 'Invalid Micro RSC function content type')
  }
  if (!isRscIdentifier(functionId)) throw new RpcError('INVALID_ARGUMENT', 'Invalid Micro RSC target identifiers')
  return { target: { moduleId, buildId, functionId }, contentType, context }
}

function openMicroFlight(
  client: Pick<MicroClient, 'stream'>, service: string, method: string, metadata: Uint8Array,
  options: MicroStreamOptions,
  mapFailure?: (error: unknown) => unknown,
): RscRenderStream {
  const lifetime = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal
  const source = client.stream(service, method, metadata, { ...options, signal })
  let closing: Promise<void> | undefined
  const close = () => closing ??= Promise.resolve().then(async () => {
    lifetime.abort()
    await source.return?.()
  })
  let taken = false
  const flight = {
    [Symbol.asyncIterator]() {
      if (taken) throw new TypeError('RSC Flight stream has already been consumed')
      taken = true
      if (!mapFailure) return source
      return {
        async next() {
          try {
            return await source.next()
          } catch (error) {
            throw mapFailure(error)
          }
        },
        async return() {
          await close()
          return { done: true, value: undefined } as const
        },
      }
    },
  }
  return { flight, close }
}

/** Creates a remote renderer for bounded JSON inputs and contexts. Flight bytes remain binary. */
export function createMicroRscRenderer(
  client: Pick<MicroClient, 'stream'>,
  { service, method = defaultMethod, timeoutMs, firstResponseTimeoutMs, readIdleTimeoutMs }: MicroRscRendererOptions,
): RscRenderer {
  if (typeof service !== 'string' || !service.trim()) throw new TypeError('Expected a Micro RSC service name')
  const requestLimit = rpcPayloadLimit(method)
  return {
    async render(request): Promise<RscRenderStream> {
      const { target: { moduleId, buildId, entryId }, input, context, identifierPrefix, signal } = request
      signal?.throwIfAborted()
      const bytes = encodeEnvelope({
        version: wireVersion, target: { moduleId, buildId, entryId }, input, context,
        ...(identifierPrefix !== undefined && { identifierPrefix }),
      }, requestLimit)
      return openMicroFlight(client, service, method, bytes, {
        signal, timeoutMs, firstResponseTimeoutMs, readIdleTimeoutMs,
      })
    },
  }
}

export function createRscRpcMethod(
  renderer: RscRenderer,
  { method = defaultMethod }: RscRpcMethodOptions = {},
): Extract<RpcMethod, { mode: RpcMode.ServerStream }> {
  const requestLimit = rpcPayloadLimit(method)
  return {
    name: method,
    mode: RpcMode.ServerStream,
    async *handle({ data, signal }) {
      const request = decodeRequest(data, requestLimit)
      signal.throwIfAborted()
      try {
        const stream = await renderer.render({ ...request, signal })
        yield* streamFlight(stream, signal)
      } catch (error) {
        if (isRscRenderError(error)) throw new RpcError('NOT_FOUND', error.message, { cause: error })
        throw error
      }
    },
  }
}

function asFunctionFailure(error: unknown): unknown {
  if (!(error instanceof RpcError)) return error
  if (error.code === 'NOT_FOUND') return new RscFunctionError('FUNCTION_NOT_FOUND', error.message, { cause: error })
  if (error.code === 'INVALID_ARGUMENT') {
    return new RscFunctionError('INVALID_ARGUMENTS', error.message, { cause: error })
  }
  return error
}

/** Creates a remote function invoker whose arguments and Flight use the same bidirectional RPC. */
export function createMicroRscFunctionInvoker(
  client: Pick<MicroClient, 'stream'>,
  { service, method = defaultFunctionMethod, timeoutMs, firstResponseTimeoutMs, readIdleTimeoutMs }:
    MicroRscFunctionInvokerOptions,
): RscFunctionInvoker {
  if (typeof service !== 'string' || !service.trim()) throw new TypeError('Expected a Micro RSC service name')
  const requestLimit = rpcPayloadLimit(method)
  return {
    async invoke({ target: { moduleId, buildId, functionId }, context, contentType, body, signal }) {
      signal?.throwIfAborted()
      let metadata: Uint8Array
      try {
        metadata = encodeEnvelope({
          version: wireVersion, target: { moduleId, buildId, functionId }, contentType, context,
        }, requestLimit)
      } catch (error) {
        throw asFunctionFailure(error)
      }
      return openMicroFlight(client, service, method, metadata, {
        signal, timeoutMs, firstResponseTimeoutMs, readIdleTimeoutMs,
        input: () => rpcFrames(body),
      }, asFunctionFailure)
    },
  }
}

export function createRscFunctionRpcMethod(
  invoker: RscFunctionInvoker,
  { method = defaultFunctionMethod }: RscRpcMethodOptions = {},
): Extract<RpcMethod, { mode: RpcMode.Bidi }> {
  const requestLimit = rpcPayloadLimit(method)
  return {
    name: method,
    mode: RpcMode.Bidi,
    async *handle({ data, input, signal }) {
      const request = decodeFunctionRequest(data, requestLimit)
      signal.throwIfAborted()
      try {
        const stream = await invoker.invoke({ ...request, body: input, signal })
        yield* streamFlight(stream, signal)
      } catch (error) {
        if (isRscFunctionError(error)) {
          const code = error.code === 'INVALID_ARGUMENTS' ? 'INVALID_ARGUMENT' : 'NOT_FOUND'
          throw new RpcError(code, error.message, { cause: error })
        }
        throw error
      } finally {
        input.stop()
      }
    },
  }
}

function rpcFrames(source: ByteStream): ByteStream {
  return {
    [Symbol.asyncIterator]() {
      const iterator = source[Symbol.asyncIterator]()
      const end = { done: true, value: undefined } as const
      let remainder: Uint8Array | undefined
      let finished = false
      return {
        async next() {
          if (finished) return end
          const item = remainder ? { done: false, value: remainder } as const : await iterator.next()
          if (finished || item.done) {
            finished = true
            return end
          }
          const bytes = item.value
          if (bytes.byteLength <= frameLimit) {
            remainder = undefined
            return item
          }
          remainder = bytes.subarray(frameLimit)
          return { done: false, value: bytes.subarray(0, frameLimit) } as const
        },
        async return() {
          if (!finished) {
            // Forward cancellation without waiting behind an outstanding read.
            finished = true
            remainder = undefined
            await iterator.return?.()
          }
          return end
        },
      }
    },
  }
}

async function* streamFlight(stream: RscRenderStream, signal: AbortSignal): ByteStream {
  let closing: Promise<void> | undefined
  const close = () => closing ??= Promise.resolve().then(() => stream.close())
  const subscription = addAbortListener(signal, () => { void close().catch(() => {}) })
  let failed = false
  try {
    signal.throwIfAborted()
    yield* rpcFrames(stream.flight)
  } catch (error) {
    failed = true
    throw error
  } finally {
    subscription[Symbol.dispose]()
    try {
      await close()
    } catch (error) {
      // RPC has one terminal error. Preserve the dispatch or read failure when cleanup also fails.
      if (!failed) throw error
    }
  }
}
