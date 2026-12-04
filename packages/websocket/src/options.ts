import { isTimerDelay, maximumTimerDelay } from '@ainess/runtime'
import type { WebSocketNamedEndpointLimits, WebSocketOptions } from './types.js'

export type NamedEndpointLimits = Readonly<Required<WebSocketNamedEndpointLimits>>
export type WebSocketTransportOptions = Required<Omit<WebSocketOptions, 'routes' | 'named'>> & {
  readonly named: NamedEndpointLimits
}

export const defaultNamedEndpointLimits: NamedEndpointLimits = {
  maxPayload: 4 * 1024 * 1024,
  maxBufferedBytes: 8 * 1024 * 1024,
  maxQueuedMessages: 4096,
  maxConcurrentCalls: 128,
}

export function integerOption(name: string, value: number, min: number, max = 2_147_483_647): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}`)
  }
  return value
}

export function timerOption(name: string, value: number, min: number): number {
  if (!isTimerDelay(value, min)) {
    throw new RangeError(`${name} must be an integer from ${min} to ${maximumTimerDelay}`)
  }
  return value
}

export function resolveOptions(options: WebSocketOptions): WebSocketTransportOptions {
  const {
    maxPayload = 1024 * 1024,
    maxBufferedBytes = 4 * 1024 * 1024,
    heartbeatIntervalMs = 30_000,
    handshakeTimeoutMs = 5_000,
    closeTimeoutMs = 5_000,
    named = {},
  } = options
  if (typeof named !== 'object' || named === null || Array.isArray(named)) {
    throw new TypeError('named must be an object')
  }
  const defaults = defaultNamedEndpointLimits
  const {
    maxPayload: namedMaxPayload = defaults.maxPayload,
    maxBufferedBytes: namedMaxBufferedBytes = defaults.maxBufferedBytes,
    maxQueuedMessages = defaults.maxQueuedMessages,
    maxConcurrentCalls = defaults.maxConcurrentCalls,
  } = named
  return {
    maxPayload: integerOption('maxPayload', maxPayload, 1),
    maxBufferedBytes: integerOption('maxBufferedBytes', maxBufferedBytes, 1),
    named: {
      maxPayload: integerOption('named.maxPayload', namedMaxPayload, 1),
      maxBufferedBytes: integerOption('named.maxBufferedBytes', namedMaxBufferedBytes, 1),
      maxQueuedMessages: integerOption('named.maxQueuedMessages', maxQueuedMessages, 1),
      maxConcurrentCalls: integerOption('named.maxConcurrentCalls', maxConcurrentCalls, 1),
    },
    heartbeatIntervalMs: timerOption('heartbeatIntervalMs', heartbeatIntervalMs, 0),
    handshakeTimeoutMs: timerOption('handshakeTimeoutMs', handshakeTimeoutMs, 1),
    closeTimeoutMs: timerOption('closeTimeoutMs', closeTimeoutMs, 0),
  }
}
