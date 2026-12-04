import type { NamedEndpointLimits } from './options.js'
import type { WebSocketConnection, WebSocketRouteOptions } from './types.js'

// A route module and the service that hosts it can resolve separate installations.
export const namedEndpoint = Symbol.for('@ainess/websocket/named-endpoint/v1')
export const namedEndpointLimits = Symbol.for('@ainess/websocket/named-endpoint-limits/v1')
export const registerRoute = Symbol.for('@ainess/websocket/register-route/v1')

export type TransportRoute<State> = WebSocketRouteOptions<State> & { readonly [namedEndpoint]?: true }
export type TransportConnection<State> = WebSocketConnection<State> & {
  readonly [namedEndpointLimits]?: NamedEndpointLimits
}

export function assertRoutePath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !/^\/[^\s?#]*$/u.test(path)) {
    throw new TypeError('WebSocket route paths must start with / and cannot contain whitespace, ? or #')
  }
}
