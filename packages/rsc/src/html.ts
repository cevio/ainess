import { randomUUID } from 'node:crypto'
import { Transform, type TransformCallback } from 'node:stream'
import { RewritingStream } from 'parse5-html-rewriting-stream'
import { anchorPrefix, tailPrefix } from './html/markers.js'

const defaultScriptBytes = 4 * 1024 * 1024
const tokenizerInputBytes = 16 * 1024
const maxPendingTokenBytes = 256 * 1024
const maxDocumentSuffixBytes = 64 * 1024
const nestedContexts = new Set(['template', 'svg', 'math'])
const trailingWhitespace = /^[\t\n\f\r ]*$/

export interface RscHtmlOrderOptions {
  readonly maxDeferredScriptBytes?: number
  readonly preserveScriptPositions?: boolean
}

export interface RscHtmlScriptCollectorOptions extends Pick<RscHtmlOrderOptions, 'maxDeferredScriptBytes'> {
  /** Return one HTML comment for the script's original position in the fragment. */
  readonly placeholder: (index: number) => string
}

/** Checks an optional deferred script budget in bytes. Omission selects the default. */
export function isRscDeferredScriptLimit(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
}

/** Make a matched pair of comments per script, unique to this server-rendered document. */
export function createRscHtmlScriptMarkers() {
  let group: string | undefined
  function comment(prefix: string, index: number) {
    if (!Number.isSafeInteger(index) || index < 0) throw new RangeError('Expected a nonnegative script index')
    return `<!--${prefix}${group ??= randomUUID()}:${index}-->`
  }
  return {
    placeholder: (index: number) => comment(anchorPrefix, index),
    tail: (index: number) => comment(tailPrefix, index),
  }
}

/** Streams UTF-8 HTML with all document scripts preserved at the end of the body. */
export function createRscHtmlOrderTransform({
  maxDeferredScriptBytes, preserveScriptPositions = false,
}: RscHtmlOrderOptions = {}): Transform {
  return new HtmlOrderTransform(maxDeferredScriptBytes, undefined, preserveScriptPositions && createRscHtmlScriptMarkers())
}

/** Streams fragment markup and retains complete script elements in encounter order for the document writer. */
export function createRscHtmlScriptCollector({ maxDeferredScriptBytes, placeholder }: RscHtmlScriptCollectorOptions): {
  readonly markup: Transform
  readonly scripts: readonly string[]
} {
  if (typeof placeholder !== 'function') throw new TypeError('Expected a script placeholder function')
  const scripts: string[] = []
  const markup = new HtmlOrderTransform(maxDeferredScriptBytes, script => {
    const marker = placeholder(scripts.length)
    const data = typeof marker === 'string' ? /^<!--([\s\S]*)-->$/.exec(marker)?.[1] : undefined
    if (data === undefined || /^(?:>|->)|<!--|--!?>|<!-$/.test(data)) {
      throw new TypeError('Expected a single HTML comment as the script placeholder')
    }
    scripts.push(script)
    return marker
  })
  return { markup, scripts }
}

class StreamingTextRewriter extends RewritingStream {
  #contentState = this.tokenizer.state

  recordContentState(): void {
    // parse5 chooses the content mode before it emits a complete tag, including textarea and style.
    this.#contentState = this.tokenizer.state
  }

  textPrefix(length: number): string {
    const html = this.tokenizer.preprocessor.html
    const start = html.length - length
    if (start < 0 || !length) return ''
    // Back in content mode, every byte after the last reported token is text. In an unfinished
    // token, forward only the prefix preceding its first possible markup delimiter.
    const tag = this.tokenizer.state === this.#contentState ? -1 : html.indexOf('<', start)
    return html.slice(start, tag === -1 ? html.length : tag)
  }
}

class HtmlOrderTransform extends Transform {
  readonly #decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  #rewriter?: StreamingTextRewriter
  readonly #scripts: string[] = []
  readonly #suffix: string[] = []
  readonly #nested: string[] = []
  readonly #scriptLimit: number
  #collect?: (script: string) => string
  #scriptIndex = 0
  #pendingBytes = 0
  #pendingChars = 0
  #forwardedChars = 0
  #scriptBytes = 0
  #suffixBytes = 0
  #output = ''
  #script = false
  #bodyClosed = false
  #htmlClosed = false

  constructor(
    scriptLimit = defaultScriptBytes, collect?: (script: string) => string,
    markers?: ReturnType<typeof createRscHtmlScriptMarkers> | false,
  ) {
    super()
    if (!isRscDeferredScriptLimit(scriptLimit)) {
      throw new RangeError('maxDeferredScriptBytes must be a positive safe integer')
    }
    this.#scriptLimit = scriptLimit
    this.#collect = collect
    const rewriter = this.#rewriter = new StreamingTextRewriter()
    rewriter.on('startTag', (tag, raw) => {
      rewriter.recordContentState()
      if (tag.tagName === 'script') {
        if (this.#nested.length) throw new Error('Cannot relocate a nested script from template or foreign HTML content')
        if (markers) {
          const index = this.#scriptIndex++
          const placeholder = markers.placeholder(index)
          if (this.#bodyClosed || this.#htmlClosed) this.#suffix.push(placeholder)
          else this.#appendOutput(placeholder)
          this.#scripts.push(markers.tail(index))
        }
        this.#script = true
        this.#write(raw)
        return
      }
      if (nestedContexts.has(tag.tagName) && (!tag.selfClosing || tag.tagName === 'template')) {
        this.#nested.push(tag.tagName)
      }
      this.#write(raw)
    })
    rewriter.on('endTag', (tag, raw) => {
      rewriter.recordContentState()
      if (this.#script && tag.tagName === 'script') {
        this.#write(raw)
        this.#script = false
        if (this.#collect) {
          this.#appendOutput(this.#collect(this.#scripts.join('')))
          this.#scripts.length = 0
        }
        return
      }
      if (nestedContexts.has(tag.tagName)) {
        const index = this.#nested.lastIndexOf(tag.tagName)
        if (index !== -1) this.#nested.splice(index)
      }
      if (this.#collect || this.#nested.length) {
        this.#write(raw)
      } else if (tag.tagName === 'body' && !this.#bodyClosed && !this.#htmlClosed) {
        this.#bodyClosed = true
        this.#write(raw, true)
      } else if (tag.tagName === 'html' && !this.#htmlClosed) {
        this.#htmlClosed = true
        this.#write(raw, true)
      } else {
        this.#write(raw)
      }
    })
    rewriter.on('text', (_token, raw) => this.#write(raw, trailingWhitespace.test(raw)))
    rewriter.on('comment', (_token, raw) => this.#write(raw, true))
    rewriter.on('doctype', (_token, raw) => this.#write(raw))
    rewriter.on('error', error => this.destroy(error))
  }

  #write(raw: string, validSuffix = false): void {
    const bytes = Buffer.byteLength(raw)
    this.#pendingBytes -= bytes
    this.#pendingChars -= raw.length
    if (this.#forwardedChars) {
      const sent = Math.min(this.#forwardedChars, raw.length)
      this.#forwardedChars -= sent
      raw = raw.slice(sent)
    }
    if (this.#script) {
      this.#scriptBytes += bytes
      this.#assertScriptBytes()
      this.#scripts.push(raw)
      return
    }
    if (this.#bodyClosed || this.#htmlClosed) {
      if (!validSuffix) throw new Error('Unexpected HTML markup after the document closing tag')
      this.#suffixBytes += bytes
      if (this.#suffixBytes > maxDocumentSuffixBytes) throw new RangeError('HTML document suffix is too large')
      this.#suffix.push(raw)
      return
    }
    this.#appendOutput(raw)
  }

  // Emit at input boundaries to keep early HTML streaming without flushing a compressor for every tag.
  #appendOutput(raw: string): void {
    this.#output += raw
    if (this.#output.length >= tokenizerInputBytes) this.#flushOutput()
  }

  #flushOutput(): void {
    if (this.#output.length) this.push(this.#output)
    this.#output = ''
  }

  #assertScriptBytes(pending = 0): void {
    if (this.#scriptBytes + pending > this.#scriptLimit) {
      throw new RangeError(`Deferred script content exceeds ${this.#scriptLimit} bytes`)
    }
  }

  #decode(chunk?: Buffer): string {
    try {
      return this.#decoder.decode(chunk, { stream: chunk !== undefined })
    } catch (cause) {
      throw new TypeError('HTML script ordering requires valid UTF-8', { cause })
    }
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    try {
      for (let offset = 0; offset < chunk.byteLength; offset += tokenizerInputBytes) {
        const input = this.#decode(chunk.subarray(offset, offset + tokenizerInputBytes))
        this.#pendingBytes += Buffer.byteLength(input)
        this.#pendingChars += input.length
        this.#rewriter?.write(input)
        if (this.destroyed) return done()
        if (!this.#script && !this.#bodyClosed && !this.#htmlClosed) {
          const text = this.#rewriter?.textPrefix(this.#pendingChars - this.#forwardedChars) ?? ''
          this.#forwardedChars += text.length
          this.#appendOutput(text)
        }
        if (this.#script) this.#assertScriptBytes(this.#pendingBytes)
        if (this.#pendingBytes > maxPendingTokenBytes) throw new RangeError('Unfinished HTML token is too large')
      }
      this.#flushOutput()
      done()
    } catch (error) {
      this.#flushOutput()
      done(error as Error)
    }
  }

  override _flush(done: TransformCallback): void {
    try {
      const last = this.#decode()
      this.#pendingBytes += Buffer.byteLength(last)
      this.#pendingChars += last.length
      this.#rewriter?.end(last)
      if (this.#script) throw new Error('Unterminated script in HTML document')
      if (this.#pendingBytes !== 0) throw new Error('HTML tokenizer did not preserve the complete input')
      for (const part of this.#scripts) this.#appendOutput(part)
      for (const part of this.#suffix) this.#appendOutput(part)
      this.#flushOutput()
      this.#release()
      done()
    } catch (error) {
      done(error as Error)
    }
  }

  #release() {
    this.#rewriter?.stop()
    this.#rewriter?.destroy()
    this.#rewriter = undefined
    this.#collect = undefined
    this.#scripts.length = 0
    this.#suffix.length = 0
    this.#nested.length = 0
    this.#output = ''
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    this.#release()
    done(error)
  }
}
