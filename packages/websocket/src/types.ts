import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebSocketRouteDirectoryOptions } from './loader.js'

export interface Upgrade {
  readonly request: IncomingMessage
  readonly socket: Duplex
  readonly head: Buffer
  readonly signal?: AbortSignal
}

export type WebSocketMessage = string | Uint8Array

export interface WebSocketHandshake {
  readonly request: IncomingMessage
  readonly signal: AbortSignal
}

export interface WebSocketProxyMatch {
  readonly request: IncomingMessage
  readonly pathname: string
  readonly requestTarget: string
}

export interface WebSocketProxyRequest extends WebSocketProxyMatch {
  readonly signal: AbortSignal
}

export type WebSocketProxyDecision =
  | { status: number }
  | {
    target: { protocol: 'ws:' | 'wss:', hostname: string, port: number }
    requestTarget?: string
    forwardHeaders?: readonly string[]
  }

export interface WebSocketProxyOptions {
  match(input: WebSocketProxyMatch): boolean
  resolve(input: WebSocketProxyRequest): WebSocketProxyDecision | Promise<WebSocketProxyDecision>
}

export type WebSocketAuthorization<State> =
  | { accept: true, state: State }
  | { accept: false, status: 400 | 401 | 403 | 429 }

export type WebSocketAuthorize<State> = (
  handshake: WebSocketHandshake,
) => WebSocketAuthorization<State> | Promise<WebSocketAuthorization<State>>

export interface WebSocketConnection<State = undefined> {
  readonly state: State
  readonly signal: AbortSignal
  send(message: WebSocketMessage): Promise<void>
  close(code?: number, reason?: string): void
}

export interface WebSocketCloseInfo {
  readonly code: number
  readonly reason: string
}

export interface WebSocketRouteOptions<State> {
  authorize?: WebSocketAuthorize<State>
  onOpen?(connection: WebSocketConnection<State>): void | Promise<void>
  onMessage?(connection: WebSocketConnection<State>, message: WebSocketMessage): void | Promise<void>
  onClose?(connection: WebSocketConnection<State>, info: WebSocketCloseInfo): void | Promise<void>
}

export type WebSocketRoute<State = undefined> = [State] extends [undefined]
  ? WebSocketRouteOptions<State>
  : WebSocketRouteOptions<State> & { authorize: WebSocketAuthorize<State> }

export interface WebSocketNamedEndpointLimits {
  maxPayload?: number
  maxBufferedBytes?: number
  maxQueuedMessages?: number
  maxConcurrentCalls?: number
}

export interface WebSocketOptions {
  routes?: WebSocketRouteDirectoryOptions
  maxPayload?: number
  maxBufferedBytes?: number
  named?: WebSocketNamedEndpointLimits
  heartbeatIntervalMs?: number
  handshakeTimeoutMs?: number
  closeTimeoutMs?: number
}

export interface WebSocketListenerOptions {
  port: number
  host?: string
  shutdownTimeoutMs?: number
}
