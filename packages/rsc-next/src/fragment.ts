import { addAbortListener } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { finished } from 'node:stream/promises'
import type { RscRenderer, RscRenderRequest, RscRenderStream } from '@ainess/rsc'
import { createRscClientModuleLoader, type RscClientBuild } from '@ainess/rsc/flight/modules'
import { createRscSsrDecoder } from '@ainess/rsc/flight/ssr'
import { isRscIdentifier } from '@ainess/rsc/manifest'
import type { ReactNode } from 'react'
import { renderToPipeableStream } from 'react-dom/server'
import { nextNavigationRequest } from './request.js'
import type { RscNextBrowserBuild, RscNextFragment, RscNextNavigationFragment } from './types.js'

export type { RscNextBrowserBuild, RscNextFragment, RscNextNavigationFragment } from './types.js'

interface FragmentOptions {
  readonly id: string
  readonly browserBuild?: RscNextBrowserBuild
  readonly actionPath?: string
}

export interface RscNextFragmentOptions extends FragmentOptions {
  readonly ssrBuild?: RscClientBuild
  readonly maxInlineFlightBytes?: number
}

export interface RscNextNavigationFragmentOptions extends FragmentOptions {
  readonly maxFlightBytes?: number
}

export type RscNextRouteFragmentOptions = RscNextFragmentOptions & Pick<RscNextNavigationFragmentOptions, 'maxFlightBytes'>

const defaultMaxFlightBytes = 1024 * 1024

type FragmentDecoders = Partial<Record<RscNextFragment['mode'], ReturnType<typeof createRscSsrDecoder>>>

const buildDecoders = new WeakMap<RscClientBuild, FragmentDecoders>()
const serverOnlyDecoders: FragmentDecoders = {}

function getFragmentDecoder(mode: RscNextFragment['mode'], build?: RscClientBuild) {
  const existing = build ? buildDecoders.get(build) : serverOnlyDecoders
  const decoders: FragmentDecoders = existing ?? {}
  if (!existing && build) buildDecoders.set(build, decoders)
  return decoders[mode] ??= createRscSsrDecoder(createRscClientModuleLoader(build ? [build] : []))
}

/** Renders one independently deployed build and captures the Flight consumed during SSR for hydration. */
export async function prepareRscNextFragment<Input, Context>(
  renderer: RscRenderer<Input, Context>,
  request: RscRenderRequest<Input, Context>,
  options: RscNextFragmentOptions,
): Promise<RscNextFragment> {
  const { id, ssrBuild, browserBuild, actionPath, maxInlineFlightBytes = defaultMaxFlightBytes } = options
  request.signal?.throwIfAborted()
  const { moduleId, buildId, entryId } = request.target
  const target = { moduleId, buildId, entryId }
  validateOptions(target, options, maxInlineFlightBytes, ssrBuild)
  const browser = browserBuild && { moduleId, buildId, url: browserBuild.url }
  const mode = process.env.NODE_ENV === 'production' ? 'production' : 'development'

  const cancellation = new AbortController()
  const signal = request.signal ? AbortSignal.any([request.signal, cancellation.signal]) : cancellation.signal
  const decode = getFragmentDecoder(mode, ssrBuild)
  const chunks: Buffer[] = []
  let bytes = 0
  let stream: RscRenderStream | undefined
  let failure = false

  async function* recordFlight(flight: RscRenderStream['flight']): AsyncIterable<Uint8Array> {
    for await (const part of flight) {
      signal.throwIfAborted()
      bytes += part.byteLength
      if (bytes > maxInlineFlightBytes) {
        throw new RangeError(`RSC fragment exceeded the inline Flight limit of ${maxInlineFlightBytes} bytes`)
      }
      chunks.push(Buffer.from(part))
      yield part
    }
  }

  try {
    const opening = renderer.render({ ...request, target, identifierPrefix: id, signal }).then(async opened => {
      if (signal.aborted) {
        await opened.close()
        signal.throwIfAborted()
      }
      stream = opened
      return opened
    })
    const opened = await waitForSignal(opening, signal)
    const captured = Readable.from(recordFlight(opened.flight), { signal, objectMode: false })
    const capturedEnd = finished(captured, { cleanup: true })
    void capturedEnd.catch(error => cancellation.abort(error))
    const view = await waitForSignal(decode(captured), signal)
    const [html] = await waitForSignal(Promise.all([renderMarkup(view, id, signal), capturedEnd]), signal)
    signal.throwIfAborted()
    return {
      id,
      html,
      flight: Buffer.concat(chunks, bytes).toString('base64'),
      mode,
      ...(browser && { browserBuild: browser }),
      ...(actionPath && { actionPath }),
    }
  } catch (error) {
    failure = true
    cancellation.abort(error)
    throw error
  } finally {
    if (failure) await stream?.close().catch(() => {})
    else await stream?.close()
  }
}

/** Prepares a single-use Flight stream for a native Next App Router navigation or refresh. */
export function prepareRscNextNavigationFragment<Input, Context>(
  renderer: RscRenderer<Input, Context>,
  request: RscRenderRequest<Input, Context>,
  options: RscNextNavigationFragmentOptions,
): RscNextNavigationFragment {
  const { id, browserBuild, actionPath, maxFlightBytes = defaultMaxFlightBytes } = options
  request.signal?.throwIfAborted()
  const { moduleId, buildId, entryId } = request.target
  const target = { moduleId, buildId, entryId }
  validateOptions(target, options, maxFlightBytes)
  const browser = browserBuild && { moduleId, buildId, url: browserBuild.url }
  return {
    kind: 'navigation',
    id,
    flight: navigationFlight(renderer, { ...request, target, identifierPrefix: id }, maxFlightBytes),
    mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    ...(browser && { browserBuild: browser }),
    ...(actionPath && { actionPath }),
  }
}

/** Selects the representation for requests handled by withRscNextContentFirst. */
export function prepareRscNextRouteFragment<Input, Context>(
  renderer: RscRenderer<Input, Context>,
  request: RscRenderRequest<Input, Context>,
  options: RscNextRouteFragmentOptions,
): Promise<RscNextFragment> | RscNextNavigationFragment {
  return nextNavigationRequest.getStore()
    ? prepareRscNextNavigationFragment(renderer, request, options)
    : prepareRscNextFragment(renderer, request, options)
}

function navigationFlight<Input, Context>(
  renderer: RscRenderer<Input, Context>, request: RscRenderRequest<Input, Context>, limit: number,
): ReadableStream<Uint8Array> {
  const cancellation = new AbortController()
  const signal = request.signal ? AbortSignal.any([request.signal, cancellation.signal]) : cancellation.signal
  let subscription: Disposable | undefined
  let stream: RscRenderStream | undefined
  let iterator: AsyncIterator<Uint8Array> | undefined
  let closing: Promise<void> | undefined
  let stopped = false
  let bytes = 0

  function stop() {
    stopped = true
    subscription?.[Symbol.dispose]()
  }

  function closeRender() {
    const opened = stream
    if (opened) {
      stream = undefined
      iterator = undefined
      closing ??= Promise.resolve().then(() => opened.close())
    }
    return closing
  }

  function fail(controller: ReadableByteStreamController, error: unknown) {
    if (stopped) return
    stop()
    controller.error(error)
    cancellation.abort(error)
    void closeRender()?.catch(() => {})
  }

  return new ReadableStream({
    type: 'bytes',
    async pull(controller) {
      try {
        signal.throwIfAborted()
        subscription ??= addAbortListener(signal, () => fail(controller, signal.reason))
        stream ??= await renderer.render({ ...request, signal })
        if (stopped) {
          // A renderer can resolve after the downstream read has already been canceled.
          await closeRender()?.catch(() => {})
          return
        }
        const source = iterator ??= stream.flight[Symbol.asyncIterator]()
        let item: IteratorResult<Uint8Array>
        do {
          item = await source.next()
          if (stopped) return
        } while (!item.done && item.value.byteLength === 0)
        if (item.done) {
          await closeRender()
          if (stopped) return
          stop()
          controller.close()
          controller.byobRequest?.respond(0)
          return
        }
        bytes += item.value.byteLength
        if (bytes > limit) throw new RangeError(`RSC navigation exceeded the Flight limit of ${limit} bytes`)
        // A byte controller detaches the array buffer, which may still belong to the renderer.
        controller.enqueue(new Uint8Array(item.value))
      } catch (error) {
        fail(controller, error)
      }
    },
    async cancel(reason) {
      stop()
      cancellation.abort(reason)
      await closeRender()
    },
  }, { highWaterMark: 0 })
}

function validateOptions(
  target: RscRenderRequest['target'], { id, browserBuild, actionPath }: FragmentOptions, limit: number,
  ssrBuild?: RscClientBuild,
): void {
  if (!isRscIdentifier(id)) throw new TypeError('RSC fragment ID must be a valid RSC identifier')
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError('Expected a positive Flight byte limit')
  if (ssrBuild && (ssrBuild.moduleId !== target.moduleId || ssrBuild.buildId !== target.buildId)) {
    throw new TypeError('RSC fragment SSR build must match its render target')
  }
  if (browserBuild && (browserBuild.moduleId !== target.moduleId || browserBuild.buildId !== target.buildId)) {
    throw new TypeError('RSC fragment browser build must match its render target')
  }
  if (browserBuild && (typeof browserBuild.url !== 'string' || !/^(?:\/(?!\/)|https?:\/\/)/i.test(browserBuild.url) ||
    /[\s\\]/.test(browserBuild.url))) {
    throw new TypeError('RSC fragment browser build URL must be a root-relative path or an HTTP URL')
  }
  if (actionPath !== undefined &&
    (typeof actionPath !== 'string' || !/^\/(?!\/)/.test(actionPath) || /[\s\\#]/.test(actionPath))) {
    throw new TypeError('RSC fragment action path must be a root-relative URL')
  }
}

async function waitForSignal<T>(task: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  let subscription: Disposable | undefined
  const cancelled = new Promise<never>((_, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason))
  })
  try {
    const value = await Promise.race([task, cancelled])
    signal.throwIfAborted()
    return value
  } finally {
    subscription?.[Symbol.dispose]()
  }
}

async function renderMarkup(view: ReactNode, identifierPrefix: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const output = new PassThrough({ signal })
  const rendering = renderToPipeableStream(view, {
    identifierPrefix,
    onAllReady() {
      if (!signal.aborted && !output.destroyed) rendering.pipe(output)
    },
    onError(error) {
      if (!signal.aborted) {
        output.destroy(error instanceof Error ? error : new Error('RSC fragment rendering failed', { cause: error }))
      }
    },
  })
  const subscription = addAbortListener(signal, () => rendering.abort(signal.reason))
  try {
    return await text(output)
  } finally {
    subscription[Symbol.dispose]()
    if (!output.readableEnded && !signal.aborted) rendering.abort()
    output.destroy()
  }
}
