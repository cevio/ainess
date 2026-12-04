import { waitForTask } from './wait.js'

export const maximumTimerDelay = 2_147_483_647

export function isTimerDelay(value: unknown, minimum = 1): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximumTimerDelay
}

/** Converts a caller-validated delay to an absolute time on the local monotonic clock. */
export function deadlineAfter(delayMs?: number): number {
  return delayMs === undefined ? Infinity : performance.now() + delayMs
}

export function deadlineReached(at: number): boolean {
  return at !== Infinity && performance.now() >= at
}

/** Checks the validation capability used at schema declaration boundaries. */
export function hasStandardSchemaValidator(value: unknown): boolean {
  const schema = value as { '~standard'?: { validate?: unknown } } | null | undefined
  return typeof schema?.['~standard']?.validate === 'function'
}

/** Stops waiting on abort while leaving the already-started task with its caller. */
export function waitForSignal<T>(task: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  return waitForTask(task, signal, (current, abort) => {
    current.addEventListener('abort', abort, { once: true })
    return () => current.removeEventListener('abort', abort)
  })
}

/** Samples a transport's capped exponential retry delay, in milliseconds. */
export function backoffDelay(
  initialDelayMs: number,
  maximumDelayMs: number,
  attempt: number,
  round: (delayMs: number) => number = Math.round,
  random = Math.random(),
): number {
  const ceiling = Math.min(maximumDelayMs, initialDelayMs * 2 ** Math.min(attempt, 31))
  return Math.max(1, round(ceiling * (0.5 + random * 0.5)))
}
