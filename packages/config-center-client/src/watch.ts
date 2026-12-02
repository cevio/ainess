import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { RpcError, RpcPeer, type RpcAddress } from '@ainess/rpc'
import { applyConfigDelta, configSelections, initialSnapshot } from './projection.js'
import { configWatchMethod, decodeConfigMessages, decodeConfigWatchRequest } from './protocol.js'
import type { ConfigSnapshot } from './protocol.js'

export interface WatchedConfig<T> {
  readonly initial: Readonly<T>
  latest(): Readonly<T>
  onChange(listener: (value: Readonly<T>) => void): () => void
}

interface WatchOptions<T> {
  resolveAddress: (signal: AbortSignal) => Promise<RpcAddress>
  request: Uint8Array
  initialTimeoutMs: number
  idleTimeoutMs: number
  parse: (snapshot: ConfigSnapshot) => T
  report: (error: unknown) => void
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
    await frames.return?.()
  }
}

async function receive<T>(
  options: WatchOptions<T>,
  selected: ReturnType<typeof configSelections>,
  signal: AbortSignal,
  accept: (snapshot: ConfigSnapshot) => void,
): Promise<void> {
  const { request, idleTimeoutMs } = options
  const address = await options.resolveAddress(signal)
  const peer = await RpcPeer.connect(address, { signal })
  let snapshot: ConfigSnapshot | undefined
  try {
    for await (const message of decodeConfigMessages(readFrames(peer, request, idleTimeoutMs, signal))) {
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
  return error instanceof RpcError
    && (error.code === 'UNAVAILABLE' || error.code === 'DEADLINE_EXCEEDED' || error.code === 'CANCELLED')
}

function notify<T>(listener: (value: Readonly<T>) => void, value: Readonly<T>, report: WatchOptions<T>['report']): void {
  try {
    void Promise.resolve(listener(value)).catch(report)
  } catch (error) {
    report(error)
  }
}

function parseCandidate<T>(parse: WatchOptions<T>['parse'], snapshot: ConfigSnapshot): Readonly<T> {
  const value = parse(snapshot)
  if (value !== null && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function') {
    void Promise.resolve(value).catch(() => {})
    throw new TypeError('Configuration parser must return synchronously')
  }
  return Object.freeze(value)
}

export function startWatch<T>(options: WatchOptions<T>, lifecycle: AbortController) {
  const { signal } = lifecycle
  const selected = configSelections(decodeConfigWatchRequest(options.request))
  const listeners = new Set<(value: Readonly<T>) => void>()
  let latest: Readonly<T>
  let binding: WatchedConfig<T> | undefined
  let resolveReady!: (value: WatchedConfig<T>) => void
  let rejectReady!: (reason: unknown) => void
  const ready = new Promise<WatchedConfig<T>>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const timeout = setTimeout(() => {
    lifecycle.abort(new RpcError('DEADLINE_EXCEEDED', 'Timed out waiting for the initial configuration snapshot'))
  }, options.initialTimeoutMs).unref()

  const accept = (snapshot: ConfigSnapshot) => {
    let value: Readonly<T>
    try {
      value = parseCandidate(options.parse, snapshot)
    } catch (error) {
      if (!binding) throw new TypeError('Invalid initial configuration snapshot', { cause: error })
      options.report(error)
      return
    }
    if (binding && isDeepStrictEqual(value, latest)) return
    latest = value
    if (binding) {
      for (const listener of Array.from(listeners)) notify(listener, value, options.report)
    } else {
      binding = Object.freeze({
        initial: value,
        latest: () => latest,
        onChange(listener: (value: Readonly<T>) => void) {
          signal.throwIfAborted()
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      })
      clearTimeout(timeout)
      resolveReady(binding)
    }
  }

  const run = async () => {
    let retryMs = initialRetryMs
    while (!signal.aborted) {
      let connectedAt: number | undefined
      try {
        await receive(options, selected, signal, (snapshot) => {
          connectedAt ??= performance.now()
          accept(snapshot)
        })
      } catch (error) {
        if (signal.aborted) break
        if (!binding && !retryable(error)) throw error
        options.report(error)
      }
      if (connectedAt !== undefined && performance.now() - connectedAt >= maxRetryMs) retryMs = initialRetryMs
      const pause = Math.ceil(retryMs * (0.5 + Math.random() * 0.5))
      await delay(pause, undefined, { signal })
      retryMs = Math.min(retryMs * 2, maxRetryMs)
    }
    signal.throwIfAborted()
  }
  const closed = run().catch((error: unknown) => {
    if (!binding) rejectReady(signal.aborted ? signal.reason : error)
    else if (!signal.aborted) options.report(error)
  }).finally(() => {
    clearTimeout(timeout)
    listeners.clear()
  })
  return { ready, closed }
}
