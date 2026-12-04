interface LegacyFollower {
  readonly source: AbortSignal
  readonly signal: AbortSignal
  abortOrder: number
}

const legacyFollowers = new WeakMap<AbortSignal, LegacyFollower>()
let abortOrder = 0

function legacyFollower(source: AbortSignal): LegacyFollower {
  const existing = legacyFollowers.get(source)
  if (existing) return existing
  // Request creates a dependent signal without sending a request. Reuse it for repeated stream waits.
  const follower = { source, signal: new Request('about:blank', { signal: source }).signal, abortOrder: 0 }
  legacyFollowers.set(source, follower)
  return follower
}

function subscribe(signal: AbortSignal, notify: () => void): () => void {
  signal.addEventListener('abort', notify, { once: true })
  return () => signal.removeEventListener('abort', notify)
}

function observeLegacy(follower: LegacyFollower, listener: () => void): () => void {
  return subscribe(follower.signal, () => {
    // A listener may synchronously abort another source before the remaining listeners run.
    follower.abortOrder ||= ++abortOrder
    listener()
  })
}

/** Subscribes to future cancellation without relying on propagation on the source signal. */
export function observeAbort(signal: AbortSignal, listener: () => void): () => void {
  if (typeof AbortSignal.any === 'function') return subscribe(AbortSignal.any([signal]), () => listener())
  return observeLegacy(legacyFollower(signal), listener)
}

/** Combines cancellation sources for a scope and releases compatibility subscriptions when it ends. */
export function createAbortScope(signals: readonly AbortSignal[]): { signal: AbortSignal; dispose(): void } {
  if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any([...signals]), dispose() {} }

  const combined = new AbortController()
  const subscriptions: (() => void)[] = []
  const dispose = () => {
    for (const stop of subscriptions.splice(0)) stop()
  }
  const aborted = signals.find(signal => signal.aborted)
  if (aborted) combined.abort(aborted.reason)
  else {
    const followers = signals.map(legacyFollower)
    for (const follower of followers) {
      subscriptions.push(observeLegacy(follower, () => {
        let first = follower
        for (const source of followers) {
          if (source.abortOrder > 0 && source.abortOrder < first.abortOrder) first = source
        }
        dispose()
        combined.abort(first.source.reason)
      }))
    }
  }
  return { signal: combined.signal, dispose }
}
