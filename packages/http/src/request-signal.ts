import type { Readable } from 'node:stream'
import { requestSignalStorage, responseSignals } from './request-signal-storage.js'

/** Returns the signal of the current request handled by httpListener. */
export function getHttpRequestSignal(): AbortSignal | undefined {
  return requestSignalStorage.getStore()
}

/** Associates a response stream with the signal already used to cancel it. */
export function bindHttpResponseSignal(body: Readable, signal: AbortSignal): void {
  responseSignals.set(body, signal)
}
