import { isAbortFromSignal, waitForSignal } from '@ainess/runtime'

interface QueueNode<Value> {
  readonly value: Value
  readonly bytes: number
  next?: QueueNode<Value>
}

interface Reader<Value> {
  resolve(result: IteratorResult<Value>): void
  reject(error: unknown): void
  next?: Reader<Value>
}

export class WebSocketBufferBudget {
  private bytes = 0
  private messages = 0

  constructor(private readonly maxBytes: number, private readonly maxMessages: number) {}

  reserve(bytes: number): boolean {
    if (this.messages >= this.maxMessages || this.bytes + bytes > this.maxBytes) return false
    this.messages++
    this.bytes += bytes
    return true
  }

  release(bytes: number, messages = 1): void {
    this.messages -= messages
    this.bytes -= bytes
  }
}

interface Reservation {
  budget: WebSocketBufferBudget
  bytes: number
  messages: number
}

// Explicit reads and discards release capacity immediately. Abandoned, completed streams release it on collection.
const reservations = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry<Reservation>(({ budget, bytes, messages }) => { budget.release(bytes, messages) })
  : undefined

class Fifo<Node extends { next?: Node }> {
  private first?: Node
  private last?: Node

  push(node: Node): void {
    if (this.last) this.last.next = node
    else this.first = node
    this.last = node
  }

  shift(): Node | undefined {
    const node = this.first
    if (!node) return
    this.first = node.next
    if (!this.first) this.last = undefined
    return node
  }

  clear(): void {
    this.first = this.last = undefined
  }
}

export class WebSocketStreamQueue<Value> implements AsyncIterable<Value> {
  private readonly values = new Fifo<QueueNode<Value>>()
  private readonly readers = new Fifo<Reader<Value>>()
  private terminal?: { error?: { reason: unknown } }
  private readonly reservation?: Reservation

  constructor(budget?: WebSocketBufferBudget) {
    if (budget) {
      this.reservation = { budget, bytes: 0, messages: 0 }
      reservations?.register(this, this.reservation)
    }
  }

  push(value: Value): void {
    if (!this.tryPush(value, 0) && !this.terminal) throw new RangeError('WebSocket stream buffer limit exceeded')
  }

  tryPush(value: Value, bytes: number): boolean {
    if (this.terminal) return false
    const reader = this.readers.shift()
    if (reader) {
      reader.resolve({ value, done: false })
      return true
    }
    const reservation = this.reservation
    if (reservation) {
      if (!reservation.budget.reserve(bytes)) return false
      reservation.bytes += bytes
      reservation.messages++
    }
    this.values.push({ value, bytes })
    return true
  }

  next(): Promise<IteratorResult<Value>> {
    const node = this.values.shift()
    if (node) {
      if (this.reservation) this.release(this.reservation, node.bytes, 1)
      return Promise.resolve({ value: node.value, done: false })
    }
    if (this.terminal?.error) return Promise.reject(this.terminal.error.reason)
    if (this.terminal) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve, reject) => { this.readers.push({ resolve, reject }) })
  }

  end(): void {
    if (this.terminal) return
    this.terminal = {}
    for (let reader = this.readers.shift(); reader; reader = this.readers.shift()) {
      reader.resolve({ value: undefined, done: true })
    }
  }

  discard(): void {
    this.clearValues()
    this.terminal = undefined
    this.end()
  }

  fail(reason: unknown, { drain = false }: { drain?: boolean } = {}): void {
    this.terminal = { error: { reason } }
    if (!drain) this.clearValues()
    for (let reader = this.readers.shift(); reader; reader = this.readers.shift()) {
      reader.reject(reason)
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Value> {
    return { next: () => this.next() }
  }

  private release(reservation: Reservation, bytes: number, messages: number): void {
    reservation.budget.release(bytes, messages)
    reservation.bytes -= bytes
    reservation.messages -= messages
  }

  private clearValues(): void {
    this.values.clear()
    const reservation = this.reservation
    if (reservation) this.release(reservation, reservation.bytes, reservation.messages)
  }
}

export function waitWithAbort<Value>(work: PromiseLike<Value>, signal: AbortSignal): Promise<Value> {
  return waitForSignal(work, signal)
}

export async function pumpWebSocketStream<Value>(
  source: AsyncIterable<Value>,
  signal: AbortSignal,
  write: (value: Value) => void | Promise<void>,
  onDetachedError?: (error: unknown) => void | Promise<void>,
): Promise<void> {
  signal.throwIfAborted()
  const iterator = source[Symbol.asyncIterator]()
  let ended = false
  let chunksThisTurn = 0
  let yieldTimer: ReturnType<typeof setTimeout> | undefined
  let waiting: Promise<unknown> | undefined
  async function reportDetached(error: unknown) {
    if (!onDetachedError || isAbortFromSignal(error, signal)) return
    try {
      await onDetachedError(error)
    } catch {
      // The observer cannot change the result of a detached operation.
    }
  }
  try {
    while (true) {
      signal.throwIfAborted()
      const reading = Promise.resolve(iterator.next())
      waiting = reading
      const result = await waitWithAbort(reading, signal)
      waiting = undefined
      signal.throwIfAborted()
      if (result.done) {
        ended = true
        return
      }
      const writing = write(result.value)
      if (writing) {
        waiting = Promise.resolve(writing)
        await waitWithAbort(waiting, signal)
        waiting = undefined
      }
      if (++chunksThisTurn === 64) {
        chunksThisTurn = 0
        // An immediately ready producer must give the transport a turn to deliver replies and cancellation.
        const yielding = new Promise<void>((resolve) => {
          yieldTimer = setTimeout(resolve, 0)
        })
        await waitWithAbort(yielding, signal)
      }
    }
  } catch (error) {
    if (waiting && onDetachedError && signal.aborted && Object.is(error, signal.reason)) {
      void waiting.catch(reportDetached)
    }
    throw error
  } finally {
    clearTimeout(yieldTimer)
    if (!ended) void Promise.resolve().then(() => iterator.return?.()).catch(reportDetached)
  }
}
