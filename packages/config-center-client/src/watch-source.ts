import { setTimeout as delay } from 'node:timers/promises'
import { RpcCallIdsExhaustedError, RpcError, RpcPeer, type RpcAddress } from '@ainess/rpc'
import { backoffDelay } from '@ainess/runtime'
import { applyConfigDelta, configSelections, initialSnapshot } from './projection.js'
import {
  configWatchMethod, decodeConfigMessages, type ConfigSnapshot, type PreparedConfigWatchRequest,
} from './protocol.js'

interface TransportOptions {
  resolveAddress: (signal: AbortSignal) => Promise<RpcAddress>
  request: PreparedConfigWatchRequest
  idleTimeoutMs: number
}

interface Observer {
  snapshot(value: ConfigSnapshot): void
  error(error: unknown, terminal: boolean): void
}

const initialRetryMs = 100
const maxRetryMs = 5000

async function* readFrames(
  peer: RpcPeer,
  request: Uint8Array,
  idleTimeoutMs: number,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const idle = new AbortController()
  const frames = peer.stream(configWatchMethod, request, { signal: AbortSignal.any([signal, idle.signal]) })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    while (!signal.aborted) {
      timer = setTimeout(() => idle.abort(new RpcError('DEADLINE_EXCEEDED', 'Configuration stream became idle')),
        idleTimeoutMs).unref()
      const frame = await frames.next()
      clearTimeout(timer)
      if (frame.done) return
      yield frame.value
    }
  } catch (error) {
    idle.signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    await frames.return()
  }
}

async function receive(
  options: TransportOptions,
  selected: ReturnType<typeof configSelections>,
  signal: AbortSignal,
  accept: (snapshot: ConfigSnapshot) => void,
): Promise<void> {
  const { request, idleTimeoutMs } = options
  const address = await options.resolveAddress(signal)
  const peer = await RpcPeer.connect(address, { signal })
  let snapshot: ConfigSnapshot | undefined
  try {
    for await (const message of decodeConfigMessages(readFrames(peer, request.bytes, idleTimeoutMs, signal))) {
      signal.throwIfAborted()
      if (message.type === 'heartbeat') continue
      if (message.type === 'snapshot' && !snapshot) snapshot = initialSnapshot(message, selected)
      else if (message.type === 'delta' && snapshot) snapshot = applyConfigDelta(snapshot, message, selected)
      else throw new TypeError('The configuration stream must begin with a single snapshot')
      accept(snapshot)
    }
    signal.throwIfAborted()
    throw new RpcError('UNAVAILABLE', 'Configuration stream closed')
  } finally {
    await peer.close()
  }
}

function retryable(error: unknown): boolean {
  return error instanceof RpcCallIdsExhaustedError || (error instanceof RpcError
    && (error.code === 'UNAVAILABLE' || error.code === 'DEADLINE_EXCEEDED' || error.code === 'CANCELLED'))
}

const pools = new WeakMap<object, Map<object | string, Map<string, ConfigWatchSource>>>()

/** Share only wire-identical subscriptions under the same source and timeout policy. */
export function configWatchSource(root: object, source: object | string, options: TransportOptions): ConfigWatchSource {
  let sources = pools.get(root)
  if (!sources) pools.set(root, sources = new Map())
  let subscriptions = sources.get(source)
  if (!subscriptions) sources.set(source, subscriptions = new Map())
  const key = options.idleTimeoutMs + ':' + Buffer.from(options.request.bytes).toString('base64')
  const existing = subscriptions.get(key)
  if (existing) return existing

  const watch = new ConfigWatchSource(options, () => {
    subscriptions.delete(key)
    if (subscriptions.size === 0) sources.delete(source)
  })
  subscriptions.set(key, watch)
  return watch
}

class ConfigWatchSource {
  #lifetime = new AbortController()
  #observers = new Set<Observer>()
  #current?: ConfigSnapshot
  #failure?: { error: unknown }
  #task: Promise<void>

  constructor(options: TransportOptions, private readonly onEmpty: () => void) {
    this.#task = Promise.resolve().then(() => this.run(options)).catch((error: unknown) => {
      if (!this.#lifetime.signal.aborted) {
        this.#failure = { error }
        for (const observer of this.#observers) observer.error(error, true)
      }
    })
  }

  subscribe(observer: Observer): () => Promise<void> {
    this.#observers.add(observer)
    if (this.#failure) observer.error(this.#failure.error, true)
    else if (this.#current) observer.snapshot(this.#current)
    return () => {
      if (!this.#observers.delete(observer) || this.#observers.size !== 0) return Promise.resolve()
      this.onEmpty()
      this.#lifetime.abort()
      return this.#task
    }
  }

  private async run(options: TransportOptions) {
    const { signal } = this.#lifetime
    const selections = configSelections(options.request)
    let attempts = 0
    while (!signal.aborted) {
      let connectedAt: number | undefined
      try {
        await receive(options, selections, signal, (snapshot) => {
          connectedAt ??= performance.now()
          this.#current = snapshot
          for (const observer of this.#observers) observer.snapshot(snapshot)
        })
      } catch (error) {
        if (signal.aborted) break
        this.#current = undefined
        if (!retryable(error)) throw error
        for (const observer of this.#observers) observer.error(error, false)
      }
      if (connectedAt !== undefined && performance.now() - connectedAt >= maxRetryMs) attempts = 0
      await delay(backoffDelay(initialRetryMs, maxRetryMs, attempts++, Math.ceil), undefined, { signal })
    }
  }
}
