import { addAbortListener } from 'node:events'
import { waitForTask } from './wait.js'

export { isAbortFromSignal } from './wait.js'

/** Node variant that observes abort even when another listener stops propagation. */
export function waitForSignal<T>(task: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  return waitForTask(task, signal, (current, abort) => {
    const subscription = addAbortListener(current, abort)
    return () => subscription[Symbol.dispose]()
  })
}

/** Links a resource's signal to its caller only while startup is in progress. */
export async function withStartupSignal<T>(
  signal: AbortSignal,
  start: (startup: AbortSignal) => T | PromiseLike<T>,
): Promise<T> {
  signal.throwIfAborted()
  const startup = new AbortController()
  const subscription = addAbortListener(signal, () => startup.abort(signal.reason))
  try {
    const result = await start(startup.signal)
    signal.throwIfAborted()
    return result
  } finally {
    subscription[Symbol.dispose]()
  }
}
