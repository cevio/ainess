import { addAbortListener } from 'node:events'
import { RpcError } from '@ainess/rpc'
import { deadlineAfter, deadlineReached } from '@ainess/runtime'
import type { ConfigSnapshot } from './protocol.js'
import { equalParsedSnapshots, ownParsedSnapshot, type ParsedSnapshot } from './snapshot.js'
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

function notify<T>(
  listener: (value: Readonly<T>) => void,
  value: ParsedSnapshot<T>,
  report: WatchOptions<T>['report'],
): void {
  try {
    void Promise.resolve(listener(value.read())).catch(report)
  } catch (error) {
    report(error)
  }
}

function parseCandidate<T>(parse: WatchOptions<T>['parse'], snapshot: ConfigSnapshot): ParsedSnapshot<T> {
  const value = parse(snapshot)
  if (value !== null && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function') {
    void Promise.resolve(value).catch(() => {})
    throw new TypeError('Configuration parser must return synchronously')
  }
  return ownParsedSnapshot(value)
}

export function startWatch<T>(
  options: WatchOptions<T>, lifecycle: AbortController, source: ReturnType<typeof configWatchSource>,
) {
  const { signal } = lifecycle
  const listeners = new Map<(value: Readonly<T>) => void, number>()
  let latest: ParsedSnapshot<T>
  let binding: WatchedConfig<T> | undefined
  let resolveReady!: (value: WatchedConfig<T>) => void
  let rejectReady!: (reason: unknown) => void
  const ready = new Promise<WatchedConfig<T>>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const initialDeadline = deadlineAfter(options.initialTimeoutMs)
  const expireInitial = () => {
    lifecycle.abort(new RpcError('DEADLINE_EXCEEDED', 'Timed out waiting for the initial configuration snapshot'))
  }
  const timeout = setTimeout(expireInitial, options.initialTimeoutMs).unref()
  const stopped = () => {
    if (!signal.aborted && !binding && deadlineReached(initialDeadline)) expireInitial()
    return signal.aborted
  }

  const accept = (snapshot: ConfigSnapshot) => {
    if (stopped()) return
    let value: ParsedSnapshot<T>
    try {
      value = parseCandidate(options.parse, snapshot)
      if (binding && equalParsedSnapshots(value, latest)) return
    } catch (error) {
      if (stopped()) return
      if (binding) options.report(error)
      else rejectReady(new TypeError('Invalid initial configuration snapshot', { cause: error }))
      return
    }
    if (stopped()) return
    latest = value
    if (binding) {
      for (const listener of Array.from(listeners.keys())) notify(listener, value, options.report)
    } else {
      binding = Object.freeze({
        get initial() { return value.read() },
        latest: () => latest.read(),
        onChange(listener: (value: Readonly<T>) => void) {
          signal.throwIfAborted()
          listeners.set(listener, (listeners.get(listener) ?? 0) + 1)
          let active = true
          return () => {
            if (!active) return
            active = false
            const count = listeners.get(listener) ?? 0
            if (count <= 1) listeners.delete(listener)
            else listeners.set(listener, count - 1)
          }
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
      if (stopped()) return
      if (!binding && !retryable(error)) rejectReady(error)
      else options.report(error)
    },
  })
  // addAbortListener also runs cleanup when a cached snapshot aborted during subscribe().
  addAbortListener(signal, () => {
    clearTimeout(timeout)
    listeners.clear()
    if (!binding) rejectReady(signal.reason)
    finish(release())
  })

  return { ready, closed }
}
