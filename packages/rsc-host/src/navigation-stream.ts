import type { RscRenderStream } from '@ainess/rsc'
import type { ReactNode } from 'react'
import { parseRscNavigationMetadata, type RscNavigationMetadata } from './navigation-shape.js'

// Header: one kind byte, then big-endian uint32 slot ordinal and payload length.
const headerSize = 9
const metadataFrame = 1
const flightFrame = 2
const slotEnd = 3
const documentEnd = 4
const maxFrameBytes = 64 * 1024
const maxMetadataBytes = 1024 * 1024

function frame(kind: number, slot: number, bytes?: Uint8Array): Uint8Array {
  const size = bytes?.byteLength ?? 0
  const packet = new Uint8Array(headerSize + size)
  const header = new DataView(packet.buffer)
  header.setUint8(0, kind)
  header.setUint32(1, slot)
  header.setUint32(5, size)
  if (bytes) packet.set(bytes, headerSize)
  return packet
}

type OpenSlot = (signal: AbortSignal) => Promise<RscRenderStream>

interface SlotSource {
  readonly index: number
  readonly open: OpenSlot
  stream?: RscRenderStream
  reader?: AsyncIterator<Uint8Array>
  closing?: Promise<void>
  pending?: Uint8Array
}

function closeSlot(slot: SlotSource) {
  const stream = slot.stream
  if (stream) return slot.closing ??= Promise.resolve().then(() => stream.close())
}

/** Multiplex independently paced Flight producers with at most one pending read per slot. */
export function encodeRscNavigation(
  metadata: RscNavigationMetadata, opens: readonly OpenSlot[], signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  if (opens.length !== metadata.slots.length) throw new Error('Navigation render slots must match metadata')
  const lifetime = new AbortController()
  const active = AbortSignal.any([signal, lifetime.signal])

  async function* packets() {
    const slots: SlotSource[] = opens.map((open, index) => ({ open, index }))
    const ready: SlotSource[] = []
    let wake: (() => void) | undefined
    function enqueue(slot: SlotSource) {
      ready.push(slot)
      wake?.()
    }
    function abort() {
      for (const slot of slots) void closeSlot(slot)?.catch(() => {})
      wake?.()
    }
    async function advance(slot: SlotSource) {
      try {
        active.throwIfAborted()
        if (!slot.reader) {
          slot.stream = await slot.open(active)
          if (active.aborted) { await closeSlot(slot); return }
          slot.reader = slot.stream.flight[Symbol.asyncIterator]()
        }
        for (;;) {
          const item = await slot.reader.next()
          if (active.aborted) return
          if (item.done) {
            await closeSlot(slot)
            break
          }
          if (item.value.byteLength) {
            slot.pending = item.value
            break
          }
        }
        enqueue(slot)
      } catch (error) {
        lifetime.abort(error)
      }
    }

    active.addEventListener('abort', abort, { once: true })
    try {
      active.throwIfAborted()
      const bytes = new TextEncoder().encode(JSON.stringify(metadata))
      if (bytes.byteLength > maxMetadataBytes) throw new RangeError('Navigation metadata is too large')
      yield frame(metadataFrame, 0, bytes)
      active.throwIfAborted()
      for (const slot of slots) void advance(slot)
      let remaining = slots.length
      while (remaining > 0) {
        active.throwIfAborted()
        if (!ready.length) {
          await new Promise<void>(resolve => { wake = resolve })
          wake = undefined
        }
        active.throwIfAborted()
        const slot = ready.shift()!
        const bytes = slot.pending
        if (!bytes) {
          remaining--
          yield frame(slotEnd, slot.index)
        } else {
          const count = Math.min(bytes.byteLength, maxFrameBytes)
          slot.pending = count === bytes.byteLength ? undefined : bytes.subarray(count)
          yield frame(flightFrame, slot.index, bytes.subarray(0, count))
          active.throwIfAborted()
          if (slot.pending) enqueue(slot)
          else void advance(slot)
        }
        active.throwIfAborted()
      }
      yield frame(documentEnd, 0)
    } finally {
      active.removeEventListener('abort', abort)
      lifetime.abort()
      await Promise.allSettled(slots.map(closeSlot))
    }
  }

  let consumed = false
  return {
    [Symbol.asyncIterator]() {
      if (consumed) throw new TypeError('Navigation stream has already been consumed')
      consumed = true
      const iterator = packets()
      return {
        next: () => iterator.next(),
        return() { lifetime.abort(); return iterator.return() },
      }
    },
  }
}

function channel(cancel: (reason: unknown) => void) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let wake: (() => void) | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(value) { controller = value },
    pull() { wake?.() },
    cancel(reason) { cancel(reason ?? new Error('Navigation Flight reader cancelled')) },
  }, { highWaterMark: maxFrameBytes, size: chunk => chunk.byteLength })
  return {
    stream,
    ended: false,
    async write(bytes: Uint8Array, check: () => void) {
      check()
      while (controller.desiredSize !== null && controller.desiredSize <= 0) {
        await new Promise<void>(resolve => { wake = resolve })
        wake = undefined
        check()
      }
      controller.enqueue(bytes)
    },
    close() { this.ended = true; controller.close() },
    fail(reason: unknown) { controller.error(reason); wake?.() },
  }
}

type Decoder = (stream: ReadableStream<Uint8Array>) => PromiseLike<ReactNode>

export async function decodeRscNavigation(
  body: ReadableStream<Uint8Array> | null, signal: AbortSignal, makeDecoder: (metadata: RscNavigationMetadata) => Decoder,
): Promise<{
  metadata: RscNavigationMetadata
  views: readonly Promise<ReactNode>[]
  completed: Promise<void>
}> {
  if (!body) throw new Error('Missing navigation response body')
  const reader = body.getReader()
  const slots: ReturnType<typeof channel>[] = []
  let failed = false
  let failure: unknown
  let rejectViews!: (reason: unknown) => void
  const cancelled = new Promise<never>((_, reject) => { rejectViews = reject })
  void cancelled.catch(() => {})
  function stop(reason: unknown) {
    if (failed) return
    failed = true
    failure = reason
    rejectViews(reason)
    for (const slot of slots) slot.fail(reason)
    void reader.cancel(reason).catch(() => {})
  }
  const check = () => { if (failed) throw failure }
  const abort = () => stop(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  const unsubscribe = () => signal.removeEventListener('abort', abort)
  let pending: Uint8Array = new Uint8Array(0)

  async function available() {
    check()
    while (!pending.byteLength) {
      const part = await reader.read()
      check()
      if (part.done) return false
      pending = part.value
    }
    return true
  }
  async function take(size: number): Promise<Uint8Array> {
    if (size === 0) return new Uint8Array(0)
    if (!await available()) throw new Error('Truncated navigation response')
    if (pending.byteLength >= size) {
      const slice = pending.subarray(0, size)
      pending = pending.subarray(size)
      return slice
    }
    const combined = new Uint8Array(size)
    for (let offset = 0; offset < size;) {
      if (!await available()) throw new Error('Truncated navigation response')
      const count = Math.min(size - offset, pending.byteLength)
      combined.set(pending.subarray(0, count), offset)
      offset += count
      pending = pending.subarray(count)
    }
    return combined
  }
  async function header() {
    const bytes = await take(headerSize)
    const view = new DataView(bytes.buffer, bytes.byteOffset, headerSize)
    return { kind: view.getUint8(0), index: view.getUint32(1), size: view.getUint32(5) }
  }
  async function consume() {
    let remaining = slots.length
    for (;;) {
      const { kind, index, size } = await header()
      if (kind === documentEnd) {
        if (index || size || remaining) throw new Error('Invalid navigation document end')
        if (await available()) throw new Error('Unexpected bytes after navigation document end')
        return
      }
      const slot = slots[index]
      if (!slot || slot.ended) throw new Error('Unknown or finished navigation slot')
      if (kind === slotEnd && size === 0) {
        remaining--
        slot.close()
      } else if (kind === flightFrame && size > 0 && size <= maxFrameBytes) {
        await slot.write(await take(size), check)
      } else {
        throw new Error('Invalid navigation Flight frame')
      }
    }
  }

  try {
    if (signal.aborted) abort()
    const { kind, index, size } = await header()
    if (kind !== metadataFrame || index || size === 0 || size > maxMetadataBytes) {
      throw new Error('Expected bounded navigation metadata as the first frame')
    }
    const json = new TextDecoder('utf-8', { fatal: true }).decode(await take(size))
    const metadata = parseRscNavigationMetadata(JSON.parse(json))
    const decode = makeDecoder(metadata)
    const views = metadata.slots.map(() => {
      const slot = channel(stop)
      slots.push(slot)
      const view = Promise.race([Promise.resolve().then(() => decode(slot.stream)), cancelled])
      void view.catch(stop)
      return view
    })
    const completed = consume().catch(error => { stop(error); throw error }).finally(() => reader.releaseLock())
    // A Flight can finish on the wire before its browser modules have loaded.
    void Promise.allSettled([completed, ...views]).then(unsubscribe)
    return { metadata, views, completed }
  } catch (error) {
    stop(error)
    reader.releaseLock()
    unsubscribe()
    throw error
  }
}
