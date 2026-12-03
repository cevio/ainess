import type { NamedEndpointLimits } from './options.js'
import type { WebSocketConnection, WebSocketRouteOptions } from './types.js'

export const namedEndpoint = Symbol('namedEndpoint')
export const namedEndpointLimits = Symbol('namedEndpointLimits')
export const registerRoute = Symbol('registerRoute')

export type TransportRoute<State> = WebSocketRouteOptions<State> & { readonly [namedEndpoint]?: true }
export type TransportConnection<State> = WebSocketConnection<State> & {
  readonly [namedEndpointLimits]?: NamedEndpointLimits
}

export function assertRoutePath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !/^\/[^\s?#]*$/u.test(path)) {
    throw new TypeError('WebSocket route paths must start with / and cannot contain whitespace, ? or #')
  }
}
