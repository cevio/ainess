import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import {
  configMessageFrames, configMessageLimit, configPathKey, encodeConfigMessage, isConfigPathPrefix, readConfigPath,
} from '@ainess/config-center-shared'
import type {
  ConfigChange, ConfigDocument, ConfigEntry, ConfigPath, ConfigSnapshot, ConfigWatchRequest,
} from '@ainess/config-center-shared'
import { RpcError, type RpcPeer } from '@ainess/rpc'
import jsonPatch from 'fast-json-patch'

const heartbeat = encodeConfigMessage({ type: 'heartbeat' })
const empty: ConfigDocument = Object.freeze({})
const maxQueuedMessages = 64
const maxQueuedBytes = configMessageLimit + 4

class WatchQueue {
  #messages: Uint8Array[] = []
  #bytes = 0
  #wake: (() => void) | undefined
  #overloaded = false

  constructor(private readonly peer: RpcPeer) {}

  push(message: Uint8Array): void {
    if (this.#overloaded) return
    if (this.#messages.length >= maxQueuedMessages || this.#bytes + message.length > maxQueuedBytes) {
      this.disconnect()
      return
    }
    this.#messages.push(message)
    this.#bytes += message.length
    this.#wake?.()
  }

  disconnect(): void {
    this.#overloaded = true
    this.#messages = []
    this.#bytes = 0
    this.#wake?.()
    void this.peer.close()
  }

  async *frames(heartbeatMs: number, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    const listener = addAbortListener(signal, () => this.#wake?.())
    try {
      while (!signal.aborted && !this.#overloaded) {
        const message = this.#messages.shift()
        if (message) {
          this.#bytes -= message.length
          yield* configMessageFrames(message)
          continue
        }
        await this.wait(heartbeatMs)
        if (!signal.aborted && !this.#overloaded && !this.#messages.length) yield* configMessageFrames(heartbeat)
      }
    } finally {
      listener[Symbol.dispose]()
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const settle = () => {
        this.#wake = undefined
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(settle, ms).unref()
      this.#wake = settle
    })
  }
}

interface Selection {
  readonly path: ConfigPath
  readonly queues: Set<WatchQueue>
}

interface SubscriptionEntry {
  readonly namespace: string
  readonly key: string
  readonly selections: Map<string, Selection>
  readonly selection: Selection
}

export class ConfigSubscriptions {
  readonly #epoch = randomUUID()
  #revision = 0
  readonly #documents = new Map<string, ConfigDocument>()
  readonly #index = new Map<string, Map<string, Selection>>()

  constructor(private readonly heartbeatMs: number) {}

  commit(namespace: string, document: ConfigDocument | undefined): void {
    const previous = this.#documents.get(namespace) ?? empty
    const current = document ?? empty
    const operations = jsonPatch.compare(previous, current)
    const selections = this.#index.get(namespace)
    const revision = this.#revision + 1
    const deliveries = operations.length && selections
      ? this.prepareDeltas(namespace, previous, current, selections, operations, revision)
      : undefined
    if (document) this.#documents.set(namespace, document)
    else this.#documents.delete(namespace)
    if (operations.length === 0) return

    this.#revision = revision
    for (const [queue, message] of deliveries ?? []) {
      if (message) queue.push(message)
      else queue.disconnect()
    }
  }

  private prepareDeltas(
    namespace: string,
    previous: ConfigDocument,
    current: ConfigDocument,
    selections: Map<string, Selection>,
    operations: readonly { path: string }[],
    revision: number,
  ): Map<WatchQueue, Uint8Array | null> {
    const changed = operations.map(({ path }) => path
      ? path.slice(1).split('/').map(jsonPatch.unescapePathComponent)
      : [])
    const changes: ConfigChange[] = []
    const batches = new Map<WatchQueue, number[]>()
    for (const { path, queues } of selections.values()) {
      if (!changed.some((item) => isConfigPathPrefix(path, item) || isConfigPathPrefix(item, path))) continue
      const value = readConfigPath(current, path)
      if (isDeepStrictEqual(value, readConfigPath(previous, path))) continue
      const index = changes.length
      changes.push(value === undefined ? { op: 'delete', path } : { op: 'set', path, value })
      for (const queue of queues) {
        const batch = batches.get(queue)
        if (batch) batch.push(index)
        else batches.set(queue, [index])
      }
    }
    const messages = new Map<string, Uint8Array | null>()
    const deliveries = new Map<WatchQueue, Uint8Array | null>()
    for (const [queue, indices] of batches) {
      const key = indices.join(',')
      let message = messages.get(key)
      if (message === undefined) {
        try {
          message = encodeConfigMessage({
            type: 'delta', epoch: this.#epoch, revision, namespace,
            changes: indices.map(index => changes[index]),
          })
        } catch (error) {
          if (!(error instanceof RpcError) || error.code !== 'RESOURCE_EXHAUSTED') throw error
          // A fresh watch can either read the current projection or receive a size error.
          message = null
        }
        messages.set(key, message)
      }
      deliveries.set(queue, message)
    }
    return deliveries
  }

  async *watch(request: ConfigWatchRequest, peer: RpcPeer, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    if (signal.aborted) return
    const queue = new WatchQueue(peer)
    queue.push(encodeConfigMessage(this.snapshot(request)))
    const registrations = this.register(request, queue)
    try {
      yield* queue.frames(this.heartbeatMs, signal)
    } finally {
      for (const { namespace, key, selections, selection } of registrations) {
        selection.queues.delete(queue)
        if (!selection.queues.size) selections.delete(key)
        if (!selections.size) this.#index.delete(namespace)
      }
    }
  }

  private snapshot(request: ConfigWatchRequest): ConfigSnapshot {
    return {
      type: 'snapshot',
      epoch: this.#epoch,
      revision: this.#revision,
      configs: request.subscriptions.map(({ namespace, paths }) => {
        const document = this.#documents.get(namespace) ?? empty
        const values: ConfigEntry[] = []
        for (const path of paths) {
          const value = readConfigPath(document, path)
          if (value !== undefined) values.push({ path, value })
        }
        return { namespace, values }
      }),
    }
  }

  private register(request: ConfigWatchRequest, queue: WatchQueue): SubscriptionEntry[] {
    const registrations: SubscriptionEntry[] = []
    for (const { namespace, paths } of request.subscriptions) {
      const selections = this.#index.get(namespace) ?? new Map<string, Selection>()
      this.#index.set(namespace, selections)
      for (const path of paths) {
        const key = configPathKey(path)
        const selection = selections.get(key) ?? { path, queues: new Set<WatchQueue>() }
        selections.set(key, selection)
        selection.queues.add(queue)
        registrations.push({ namespace, key, selections, selection })
      }
    }
    return registrations
  }
}
