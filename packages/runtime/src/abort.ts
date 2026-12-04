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
