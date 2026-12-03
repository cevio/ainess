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
  const { named = {} } = options
  if (typeof named !== 'object' || named === null || Array.isArray(named)) {
    throw new TypeError('named must be an object')
  }
  const defaults = defaultNamedEndpointLimits
  return {
    maxPayload: integerOption('maxPayload', options.maxPayload ?? 1024 * 1024, 1),
    maxBufferedBytes: integerOption('maxBufferedBytes', options.maxBufferedBytes ?? 4 * 1024 * 1024, 1),
    named: {
      maxPayload: integerOption('named.maxPayload', named.maxPayload ?? defaults.maxPayload, 1),
      maxBufferedBytes: integerOption('named.maxBufferedBytes', named.maxBufferedBytes ?? defaults.maxBufferedBytes, 1),
      maxQueuedMessages: integerOption('named.maxQueuedMessages', named.maxQueuedMessages ?? defaults.maxQueuedMessages, 1),
      maxConcurrentCalls: integerOption('named.maxConcurrentCalls', named.maxConcurrentCalls ?? defaults.maxConcurrentCalls, 1),
    },
    heartbeatIntervalMs: timerOption('heartbeatIntervalMs', options.heartbeatIntervalMs ?? 30_000, 0),
    handshakeTimeoutMs: timerOption('handshakeTimeoutMs', options.handshakeTimeoutMs ?? 5_000, 1),
    closeTimeoutMs: timerOption('closeTimeoutMs', options.closeTimeoutMs ?? 5_000, 0),
  }
}
