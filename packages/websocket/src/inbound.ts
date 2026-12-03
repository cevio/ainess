import { WebSocketStreamQueue, type WebSocketBufferBudget } from '@ainess/websocket-shared'

export class BufferedMessages<Value> implements AsyncIterable<Value> {
  private readonly queue = new WebSocketStreamQueue<{ value: Value, bytes: number }>()
  private bytes = 0
  private messages = 0
  private cleared = false

  constructor(private readonly budget: WebSocketBufferBudget) {}

  push(value: Value, bytes: number): boolean {
    if (this.cleared || !this.budget.reserve(bytes)) return false
    this.bytes += bytes
    this.messages++
    this.queue.push({ value, bytes })
    return true
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<Value> {
    for await (const { value, bytes } of this.queue) {
      if (this.cleared) return
      this.bytes -= bytes
      this.messages--
      this.budget.release(bytes)
      yield value
    }
  }

  end(): void {
    this.queue.end()
  }

  discard(): void {
    this.clear()
    this.queue.discard()
  }

  fail(reason: unknown): void {
    this.clear()
    this.queue.fail(reason)
  }

  private clear(): void {
    if (this.cleared) return
    this.cleared = true
    this.budget.release(this.bytes, this.messages)
  }
}
