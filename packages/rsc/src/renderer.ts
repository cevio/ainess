export interface RscTarget {
  readonly moduleId: string
  readonly buildId: string
  readonly entryId: string
}

export interface RscRenderRequest<Input = unknown, RequestContext = unknown> {
  readonly target: RscTarget
  /** Stable per rendered instance when composing Flight streams into one document. */
  readonly identifierPrefix?: string
  readonly input: Input
  readonly context: RequestContext
  readonly signal?: AbortSignal
}

export interface RscRenderStream {
  readonly flight: AsyncIterable<Uint8Array>
  close(): Promise<void>
}

export interface RscRenderer<Input = unknown, RequestContext = unknown> {
  render(request: RscRenderRequest<Input, RequestContext>): Promise<RscRenderStream>
}

export interface RscRendererOptions<Input, RequestContext> {
  readonly manifest: { readonly moduleId: string; readonly buildId: string; readonly entries: readonly string[] }
  render(request: RscRenderRequest<Input, RequestContext> & { signal: AbortSignal }):
    AsyncIterable<Uint8Array> | Promise<AsyncIterable<Uint8Array>>
}

const renderErrorName = 'RscRenderError'
const renderErrorCodes = ['BUILD_MISMATCH', 'ENTRY_NOT_FOUND'] as const

export class RscRenderError extends Error {
  constructor(readonly code: typeof renderErrorCodes[number], message: string) {
    super(message)
    this.name = renderErrorName
  }
}

/** Recognizes a provider's dispatch errors when packages resolve to separate module instances. */
export function isRscRenderError(error: unknown): error is RscRenderError {
  if (error instanceof RscRenderError) return true
  if (!(error instanceof Error) || Object.getOwnPropertyDescriptor(error, 'name')?.value !== renderErrorName) return false
  const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value
  return renderErrorCodes.some(known => known === code)
}

export function createRscRenderer<Input = unknown, RequestContext = unknown>(
  options: RscRendererOptions<Input, RequestContext>,
): RscRenderer<Input, RequestContext> {
  const { moduleId, buildId, entries } = options.manifest
  const entryIds = new Set(entries)
  return {
    async render(request) {
      request.signal?.throwIfAborted()
      const { target } = request
      if (target.moduleId !== moduleId || target.buildId !== buildId) {
        throw new RscRenderError('BUILD_MISMATCH', `RSC renderer serves ${moduleId}@${buildId}`)
      }
      if (!entryIds.has(target.entryId)) {
        throw new RscRenderError('ENTRY_NOT_FOUND', `Unknown RSC entry ${target.entryId}`)
      }

      return openRscFlightStream(request.signal, signal => options.render({ ...request, signal }))
    },
  }
}

export async function openRscFlightStream(
  caller: AbortSignal | undefined,
  open: (signal: AbortSignal) => AsyncIterable<Uint8Array> | Promise<AsyncIterable<Uint8Array>>,
): Promise<RscRenderStream> {
  caller?.throwIfAborted()
  const lifetime = new AbortController()
  const signal = caller ? AbortSignal.any([caller, lifetime.signal]) : lifetime.signal
  let source: AsyncIterator<Uint8Array>
  try {
    const flight = await open(signal)
    source = flight[Symbol.asyncIterator]()
  } catch (error) {
    lifetime.abort(error)
    throw error
  }
  const result = manageFlight(source, lifetime, signal)
  if (signal.aborted) {
    await result.close()
    signal.throwIfAborted()
  }
  return result
}

function manageFlight(
  source: AsyncIterator<Uint8Array>,
  lifetime: AbortController,
  signal: AbortSignal,
): RscRenderStream {
  let finished = false
  let taken = false
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    if (finished) return
    signal.removeEventListener('abort', onAbort)
    lifetime.abort()
    await source.return?.()
    finished = true
  })()
  const onAbort = () => { void close().catch(() => {}) }
  signal.addEventListener('abort', onAbort, { once: true })

  return {
    close,
    flight: {
      [Symbol.asyncIterator]() {
        if (taken) throw new TypeError('RSC Flight stream has already been consumed')
        taken = true
        return {
          async next() {
            try {
              signal.throwIfAborted()
              const item = await source.next()
              finished = item.done === true
              if (finished) signal.removeEventListener('abort', onAbort)
              signal.throwIfAborted()
              return item
            } catch (error) {
              try {
                await close()
              } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], 'Flight consumption and cleanup failed', { cause: error })
              }
              throw error
            }
          },
          async return() {
            await close()
            return { done: true, value: undefined }
          },
        }
      },
    },
  }
}
