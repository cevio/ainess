import { observeAbort } from './browser-abort.js'
import { waitForTask } from './wait.js'

export { createAbortScope, observeAbort } from './browser-abort.js'
export { isAbortFromSignal } from './wait.js'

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

interface TcpBindingOptions {
  readonly host?: string
  readonly port: number
}

/** Allows a listener to retain its bind when new options pin the address or assigned port. */
export function matchesTcpBinding(
  bound: { readonly address: string; readonly port: number },
  current: TcpBindingOptions,
  next: TcpBindingOptions,
): boolean {
  return (current.host === next.host || bound.address === next.host)
    && (current.port === next.port || bound.port === next.port)
}

function standardSchemaProperties(value: unknown): { validate?: unknown } | undefined {
  const schema = value as { '~standard'?: { validate?: unknown } } | null | undefined
  return schema?.['~standard']
}

/** Checks the validation capability without retaining the schema or its methods. */
export function hasStandardSchemaValidator(value: unknown): boolean {
  return typeof standardSchemaProperties(value)?.validate === 'function'
}

/** Captures the checked validator and invokes it with its original Standard Schema properties. */
export function captureStandardSchemaValidator<Result>(
  value: { readonly '~standard': { validate(input: unknown): Result } },
): ((input: unknown) => Result) | undefined
export function captureStandardSchemaValidator(value: unknown): ((input: unknown) => unknown) | undefined
export function captureStandardSchemaValidator(value: unknown): ((input: unknown) => unknown) | undefined {
  const properties = standardSchemaProperties(value)
  const validate = properties?.validate
  if (typeof validate !== 'function') return
  return (input) => Reflect.apply(validate, properties, [input])
}

/** Stops waiting on abort while leaving the already-started task with its caller. */
export function waitForSignal<T>(task: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  return waitForTask(task, signal, observeAbort)
}

/** Samples a transport's capped exponential retry delay, in milliseconds. */
export function backoffDelay(
  initialDelayMs: number,
  maximumDelayMs: number,
  attempt: number,
  round: (delayMs: number) => number = Math.round,
  random = Math.random(),
): number {
  const ceiling = Math.min(maximumDelayMs, initialDelayMs * 2 ** attempt)
  return Math.max(1, round(ceiling * (0.5 + random * 0.5)))
}
