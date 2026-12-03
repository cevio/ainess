import { addAbortListener } from 'node:events'
import { addAbortSignal, Readable, type Transform } from 'node:stream'
import type { RscRenderStream } from '@ainess/rsc'
import { createRscHtmlScriptCollector, createRscHtmlScriptMarkers } from '@ainess/rsc/html'
import { waitForSignal } from '@ainess/runtime/abort'
import { createElement, use, type ReactNode } from 'react'
import { renderToPipeableStream } from 'react-dom/server'
import {
  composePage, hostImportMapId, hostStyleAttribute, pagePayloadId, pageRootId,
  type RscHostBrowserBuild, type RscHostLayout, type RscHostPagePayload,
} from './page-shape.js'

export type { RscHostBrowserBuild, RscHostLayout } from './page-shape.js'

export interface RscHostImportMap {
  readonly imports?: Readonly<Record<string, string>>
  readonly scopes?: Readonly<Record<string, Readonly<Record<string, string>>>>
}

export interface RscHostDocumentOptions {
  readonly pagePath?: string
  readonly slotStyles?: readonly (readonly string[])[]
  readonly open: readonly ((signal: AbortSignal) => Promise<RscRenderStream>)[]
  readonly decode: (flight: AsyncIterable<Uint8Array>) => PromiseLike<ReactNode>
  readonly browserBuilds: readonly RscHostBrowserBuild[]
  readonly styles: readonly string[]
  readonly clientEntry: string
  readonly importMap?: RscHostImportMap
  readonly actionPath?: string
  readonly title?: string
  readonly lang?: string
  readonly nonce?: string
  readonly layout?: RscHostLayout
  readonly maxInlineFlightBytes?: number
  readonly maxDeferredScriptBytes?: number
  readonly signal: AbortSignal
}

export const defaultMaxInlineFlightBytes = 1024 * 1024

const htmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => htmlEntities[character])
}

function scriptJson(value: object): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

function documentHead({ lang, title, styles }: RscHostDocumentOptions): Buffer {
  const language = lang === undefined ? '' : ` lang="${escapeHtml(lang)}"`
  const htmlTitle = title === undefined ? '' : `<title>${escapeHtml(title)}</title>`
  const links = styles.map(href => `<link rel="stylesheet" ${hostStyleAttribute} href="${escapeHtml(href)}">`).join('')
  return Buffer.from(`<!doctype html><html${language}><head>${htmlTitle}${links}</head><body>`)
}

function* documentTail(
  options: RscHostDocumentOptions, streams: readonly string[],
  scripts: readonly string[], tailMarker: (index: number) => string,
): Generator<Buffer> {
  const nonce = options.nonce === undefined ? '' : ` nonce="${escapeHtml(options.nonce)}"`
  const importMap = options.importMap
    ? `<script type="importmap"${nonce} id="${hostImportMapId}">${scriptJson(options.importMap)}</script>` : ''
  const payload: RscHostPagePayload = {
    pagePath: options.pagePath,
    clientEntry: options.clientEntry,
    slotStyles: options.slotStyles,
    builds: options.browserBuilds,
    mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    streams,
    actionPath: options.actionPath,
    ...(scripts.length > 0 && { hasComponentScripts: true }),
  }
  if (importMap) yield Buffer.from(importMap)
  for (const [index, script] of scripts.entries()) {
    yield Buffer.from(`${tailMarker(index)}${script}`)
  }
  // A self-removing last component script must not expose the hydration payload as its sibling.
  if (scripts.length) yield Buffer.from('<!--/ainess-rsc-scripts-->')
  yield Buffer.from(`<script type="application/json" id="${pagePayloadId}"${nonce}>${scriptJson(payload)}</script>` +
    `<script type="module" src="${escapeHtml(options.clientEntry)}"${nonce}></script></body></html>`)
}

async function* streamMarkup(
  view: ReactNode, markup: Transform, signal: AbortSignal, nonce?: string,
): AsyncGenerator<Uint8Array, void> {
  signal.throwIfAborted()
  addAbortSignal(signal, markup)
  const render = renderToPipeableStream(view, {
    nonce,
    onShellReady() {
      if (!signal.aborted && !markup.destroyed) render.pipe(markup)
    },
    onError(error) {
      if (!signal.aborted) {
        markup.destroy(error instanceof Error ? error : new Error('RSC HTML rendering failed', { cause: error }))
      }
    },
  })
  const abort = addAbortListener(signal, () => render.abort(signal.reason))
  try {
    for await (const bytes of markup) yield bytes as Uint8Array
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    abort[Symbol.dispose]()
    if (!markup.readableEnded && !signal.aborted) render.abort()
    markup.destroy()
  }
}

function SlotView({ slot }: { slot: Promise<{ view: ReactNode }> }): ReactNode {
  return use(slot).view
}

function recordFlight(
  flight: AsyncIterable<Uint8Array>, record: (size: number) => void, abort: (reason: unknown) => void, signal: AbortSignal,
) {
  let finish!: (base64: string) => void
  let fail!: (reason: unknown) => void
  const completion = new Promise<string>((resolve, reject) => {
    finish = resolve
    fail = reject
  })
  // Failure can happen after the decoder resolves its root and before HTML finishes.
  void completion.catch(() => {})
  const pieces: Buffer[] = []
  const source = Readable.from((async function* () {
    let ended = false
    try {
      for await (const bytes of flight) {
        signal.throwIfAborted()
        record(bytes.byteLength)
        pieces.push(Buffer.from(bytes))
        yield bytes
      }
      ended = true
    } catch (error) {
      fail(error)
      abort(error)
      throw error
    } finally {
      if (!ended && !signal.aborted) {
        const error = new Error('RSC page decoder stopped before consuming Flight')
        fail(error)
        abort(error)
      }
    }
  })(), { objectMode: false, signal })
  source.once('end', () => {
    finish(Buffer.concat(pieces).toString('base64'))
    pieces.length = 0
  })
  source.once('error', error => {
    pieces.length = 0
    fail(error)
    abort(error)
  })
  return { source, completion }
}

async function* writeDocument(
  options: RscHostDocumentOptions, cancellation: AbortController, limit: number,
): AsyncGenerator<Uint8Array, void> {
  const signal = AbortSignal.any([options.signal, cancellation.signal])
  signal.throwIfAborted()
  const streams: RscRenderStream[] = []
  let closing: Promise<PromiseSettledResult<void>[]> | undefined
  const closeStreams = () => closing ??= Promise.allSettled(streams.map(async stream => stream.close()))
  const onAbort = addAbortListener(signal, () => { void closeStreams() })
  let bytes = 0
  let failed = false
  let completed = false
  const record = (size: number) => {
    bytes += size
    if (bytes > limit) throw new RangeError(`RSC page exceeded the inline Flight limit of ${limit} bytes`)
  }
  const slots = options.open.map(async open => {
    const stream = await open(signal)
    if (signal.aborted) {
      await stream.close()
      signal.throwIfAborted()
    }
    streams.push(stream)
    const { source, completion } = recordFlight(stream.flight, record, error => cancellation.abort(error), signal)
    return { view: await options.decode(source), completion }
  })
  const payload = Promise.all(slots.map(async slot => (await slot).completion))
  void payload.catch(error => cancellation.abort(error))

  try {
    yield documentHead(options)
    const markers = createRscHtmlScriptMarkers()
    const collector = createRscHtmlScriptCollector({
      maxDeferredScriptBytes: options.maxDeferredScriptBytes,
      placeholder: markers.placeholder,
    })
    const page = composePage(slots.map(slot => createElement(SlotView, { slot })), options.layout)
    const root = createElement('div', { id: pageRootId }, page)
    yield* streamMarkup(root, collector.markup, signal, options.nonce)
    const streamsPayload = await waitForSignal(payload, signal)
    signal.throwIfAborted()
    completed = true
    yield* documentTail(options, streamsPayload, collector.scripts, markers.tail)
  } catch (error) {
    failed = true
    cancellation.abort(error)
    throw error
  } finally {
    if (!completed) cancellation.abort()
    onAbort[Symbol.dispose]()
    const results = await closeStreams()
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
    if (!failed && errors.length) throw new AggregateError(errors, 'Could not close RSC page render streams')
  }
}

export function openRscHostDocument(options: RscHostDocumentOptions): AsyncIterable<Uint8Array> {
  const limit = options.maxInlineFlightBytes ?? defaultMaxInlineFlightBytes
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError('Expected a positive inline Flight byte limit')
  const cancellation = new AbortController()
  const document = writeDocument(options, cancellation, limit)
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => document.next(),
        return: () => {
          cancellation.abort()
          return document.return()
        },
      }
    },
  }
}
