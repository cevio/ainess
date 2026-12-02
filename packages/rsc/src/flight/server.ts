import { AsyncLocalStorage } from 'node:async_hooks'
import { addAbortListener } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import * as Flight from 'react-server-dom-webpack/server.node'
import { formatRscFunctionReference, RscFunctionError, type RscFunctionInvoker, type RscFunctionTarget } from '../functions.js'
import { isRscIdentifier, type RscManifest } from '../manifest.js'
import { openRscFlightStream } from '../renderer.js'
import { mediaType } from './function-request.js'

export const registerClientReference: <T extends object>(proxy: T, referenceId: string, exportName: string) => T =
  Flight.registerClientReference

export function registerRscServerReference<T extends (...args: never[]) => unknown>(
  implementation: T, target: RscFunctionTarget,
): T {
  return Flight.registerServerReference(implementation, formatRscFunctionReference(target), null)
}

export interface RscFlightRenderContext {
  readonly context: unknown
  readonly signal?: AbortSignal
}

const renderContext = new AsyncLocalStorage<RscFlightRenderContext>()

export function getRscRenderContext(): RscFlightRenderContext | undefined {
  return renderContext.getStore()
}

export interface RscFlightRenderOptions {
  readonly moduleId: string
  readonly buildId: string
  readonly identifierPrefix?: string
  readonly context?: unknown
  readonly signal?: AbortSignal
  readonly onError?: (error: unknown) => string | void
}

export interface RscFlightFunctionOptions {
  readonly manifest: Pick<RscManifest, 'moduleId' | 'buildId' | 'functions'>
  readonly functions: ReadonlyMap<string, (...args: unknown[]) => unknown>
  readonly onError?: RscFlightRenderOptions['onError']
}

export function createRscFlightFunctionInvoker<RequestContext = unknown>(
  options: RscFlightFunctionOptions,
): RscFunctionInvoker<RequestContext> {
  const { moduleId, buildId, functions } = options.manifest
  const implementations = new Map(options.functions)
  if (!isRscIdentifier(moduleId) || !isRscIdentifier(buildId) ||
    implementations.size !== (functions?.length ?? 0) || implementations.size !== new Set(functions).size ||
    functions?.some(id => !isRscIdentifier(id) || typeof implementations.get(id) !== 'function')) {
    throw new TypeError('RSC server function implementations do not match the manifest')
  }
  return {
    async invoke({ target, context, signal: caller, body, contentType }) {
      caller?.throwIfAborted()
      if (target.moduleId !== moduleId || target.buildId !== buildId) {
        throw new RscFunctionError('BUILD_MISMATCH', `RSC function provider serves ${moduleId}@${buildId}`)
      }
      const implementation = implementations.get(target.functionId)
      if (!implementation) throw new RscFunctionError('FUNCTION_NOT_FOUND', 'Unknown RSC server function')
      return openRscFlightStream(caller, async signal => {
        const args = await decodeFunctionArguments(body, contentType, signal)
        const request = Object.freeze({ context, signal })
        return (async function* () {
          signal.throwIfAborted()
          const result = renderContext.run(request, () => Promise.resolve().then(() => {
            signal.throwIfAborted()
            return implementation(...args)
          }))
          yield* renderRscFlight(result, { moduleId, buildId, ...request, onError: options.onError })
        })()
      })
    },
  }
}

async function decodeFunctionArguments(
  body: AsyncIterable<Uint8Array>, contentType: string, signal: AbortSignal,
): Promise<unknown[]> {
  const mime = mediaType(contentType)
  if (mime !== 'text/plain' && mime !== 'multipart/form-data') {
    throw new RscFunctionError('INVALID_ARGUMENTS', 'Unsupported RSC server function argument media type')
  }
  const input = Readable.from(body, { objectMode: false, signal })
  try {
    // Node's adapter returns a Fetch-compatible stream. DOM and Node declare different BYOB reader overloads.
    const stream = Readable.toWeb(input) as ReadableStream<Uint8Array>
    const response = new Response(stream, { headers: { 'content-type': contentType } })
    const encoded = mime === 'text/plain' ? await response.text() : await response.formData()
    signal.throwIfAborted()
    const args = await Flight.decodeReply(encoded, null)
    if (!Array.isArray(args)) throw new TypeError('Expected a server function argument array')
    return args
  } catch (error) {
    signal.throwIfAborted()
    throw new RscFunctionError('INVALID_ARGUMENTS', 'Invalid RSC server function arguments', { cause: error })
  } finally {
    input.destroy()
  }
}

export async function* renderRscFlight(
  model: unknown,
  { moduleId, buildId, context, identifierPrefix, signal, onError }: RscFlightRenderOptions,
): AsyncGenerator<Uint8Array, void> {
  signal?.throwIfAborted()
  if (!isRscIdentifier(moduleId) || !isRscIdentifier(buildId)) {
    throw new TypeError('Invalid RSC Flight module or build identifier')
  }
  const manifest = new Proxy({}, {
    get(_target, id) {
      if (typeof id !== 'string') return undefined
      const separator = id.indexOf('#')
      const reference = id.slice(0, separator)
      if (separator < 1 || !isRscIdentifier(reference)) return undefined
      return { id: `${moduleId}/${buildId}/${reference}`, chunks: [], name: id.slice(separator + 1), async: true }
    },
  })
  const request = Object.freeze({ context, signal })
  const reportError = onError ?? ((error: unknown) => {
    if (!signal?.aborted || error !== signal.reason) console.error(error)
  })
  const render = renderContext.run(request, () => Flight.renderToPipeableStream(model, manifest, {
    identifierPrefix, onError: reportError,
  }))
  const output = new PassThrough({ signal })
  const subscription = signal && addAbortListener(signal, () => renderContext.run(request, () => render.abort(signal.reason)))
  try {
    renderContext.run(request, () => render.pipe(output))
    for await (const bytes of output) {
      signal?.throwIfAborted()
      yield bytes as Uint8Array
    }
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  } finally {
    subscription?.[Symbol.dispose]()
    try {
      if (!output.readableEnded && !signal?.aborted) render.abort()
    } finally {
      output.destroy()
    }
  }
}
