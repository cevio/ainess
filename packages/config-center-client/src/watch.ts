import { addAbortListener } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { RpcError } from '@ainess/rpc'
import type { ConfigSnapshot } from './protocol.js'
import { retryable, type configWatchSource } from './watch-source.js'

export interface WatchedConfig<T> {
  readonly initial: Readonly<T>
  latest(): Readonly<T>
  onChange(listener: (value: Readonly<T>) => void): () => void
}

interface WatchOptions<T> {
  initialTimeoutMs: number
  parse: (snapshot: ConfigSnapshot) => T
  report: (error: unknown) => void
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

export function startWatch<T>(
  options: WatchOptions<T>, lifecycle: AbortController, source: ReturnType<typeof configWatchSource>,
) {
  const { signal } = lifecycle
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
    if (signal.aborted) return
    let value: Readonly<T>
    try {
      value = parseCandidate(options.parse, snapshot)
      if (binding && isDeepStrictEqual(value, latest)) return
    } catch (error) {
      if (binding) options.report(error)
      else rejectReady(new TypeError('Invalid initial configuration snapshot', { cause: error }))
      return
    }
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

  let finish!: (completion: Promise<void>) => void
  const closed = new Promise<void>(resolve => { finish = resolve })
  const release = source.subscribe({
    snapshot: accept,
    error(error) {
      if (signal.aborted) return
      if (!binding && !retryable(error)) rejectReady(error)
      else options.report(error)
    },
  })
  addAbortListener(signal, () => {
    clearTimeout(timeout)
    listeners.clear()
    if (!binding) rejectReady(signal.reason)
    finish(release())
  })

  return { ready, closed }
}
