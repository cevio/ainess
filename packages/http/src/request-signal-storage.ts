import { AsyncLocalStorage } from 'node:async_hooks'
import type { Readable } from 'node:stream'

// A bundled Next.js handler and the host can load separate copies in one Node runtime.
const storageKey = Symbol.for('@ainess/http/request-signal')
const responseSignalKey = Symbol.for('@ainess/http/response-signal')
const globals = globalThis as typeof globalThis & {
  [storageKey]?: AsyncLocalStorage<AbortSignal>
  [responseSignalKey]?: WeakMap<Readable, AbortSignal>
}

export const requestSignalStorage = globals[storageKey] ??= new AsyncLocalStorage<AbortSignal>()
export const responseSignals = globals[responseSignalKey] ??= new WeakMap<Readable, AbortSignal>()
