import { AsyncLocalStorage } from 'node:async_hooks'
import { finished, type Readable } from 'node:stream'

export interface ResponseWatch {
  failure?: Error
  stop(): void
}

// A bundled Next.js handler and the host can load separate copies in one Node runtime.
const storageKey = Symbol.for('@ainess/http/request-signal')
const responseSignalKey = Symbol.for('@ainess/http/response-signal')
const responseWatchKey = Symbol.for('@ainess/http/response-watch')
const globals = globalThis as typeof globalThis & {
  [storageKey]?: AsyncLocalStorage<AbortSignal>
  [responseSignalKey]?: WeakMap<Readable, AbortSignal>
  [responseWatchKey]?: WeakMap<Readable, ResponseWatch>
}

export const requestSignalStorage = globals[storageKey] ??= new AsyncLocalStorage<AbortSignal>()
export const responseSignals = globals[responseSignalKey] ??= new WeakMap<Readable, AbortSignal>()
export const responseWatches = globals[responseWatchKey] ??= new WeakMap<Readable, ResponseWatch>()

export function watchResponseFailure(body: Readable, onFailure?: (error: Error) => void): ResponseWatch {
  // .errored may retain the abort reason even when cleanup emits a different error.
  // Use the stored error only if the stream already closed or Koa suppressed the event.
  const report = (error: Error | null) => {
    watch.stop()
    if (!error) return
    watch.failure = error
    onFailure?.(error)
  }
  const stop = finished(body, { writable: false, error: false }, () => report(body.errored))
  const watch: ResponseWatch = {
    stop() {
      stop()
      body.off('error', report)
    },
  }
  body.once('error', report)
  return watch
}
