type ObserveAbort = (signal: AbortSignal, abort: () => void) => () => void

/** Matches a signal's reason or a Node AbortError wrapping that reason. */
export function isAbortFromSignal(error: unknown, signal?: AbortSignal): boolean {
  if (!signal?.aborted) return false
  return Object.is(error, signal.reason) || (error instanceof Error
    && (error as { code?: unknown }).code === 'ABORT_ERR' && Object.is(error.cause, signal.reason))
}

export function waitForTask<T>(
  task: PromiseLike<T>, signal: AbortSignal | undefined, observe: ObserveAbort,
): Promise<T> {
  if (!signal) return Promise.resolve(task)
  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | undefined
    const stop = () => {
      unsubscribe?.()
      unsubscribe = undefined
    }
    const abort = () => {
      stop()
      reject(signal.reason)
    }
    if (signal.aborted) abort()
    else unsubscribe = observe(signal, abort)
    // The caller can stop waiting while the operation still has an outcome to observe.
    void Promise.resolve(task).then(value => {
      stop()
      resolve(value)
    }, error => {
      stop()
      reject(error)
    })
  })
}
