import type { RpcPeer } from './peer.js'

export enum RpcMode {
  Unary = 0b00,
  ClientStream = 0b01,
  ServerStream = 0b10,
  Bidi = 0b11,
}

export type Bytes = Uint8Array
export type ByteStream = AsyncIterable<Bytes>

export interface RpcAddress {
  host: string
  port: number
}

export type RpcCloseReason = 'local' | 'remote' | 'error'

export interface RpcCloseInfo {
  readonly reason: RpcCloseReason
  readonly error: RpcError
}

export interface RpcCallFailure {
  readonly error: RpcError
  readonly source: 'remote' | 'transport' | 'local'
  readonly sentAt?: number
  readonly responseStarted?: boolean
}

export interface RpcCallOptions {
  /** Runs synchronously before each successful response frame is accepted. */
  beforeResponse?: () => void
  input?: (signal: AbortSignal) => ByteStream
  onFailure?: (failure: RpcCallFailure) => void
  onResponse?: () => void
  /** Latest OPEN submission time on the local performance.now() clock. */
  openDeadline?: { readonly at: number; readonly cause?: unknown }
  signal?: AbortSignal
  timeoutMs?: number
}

export interface RpcInput extends ByteStream {
  stop(): void
}

export interface RpcCall {
  peer: RpcPeer
  data: Bytes
  signal: AbortSignal
}

export interface RpcStreamingCall extends RpcCall {
  input: RpcInput
}

type Handler<Call, Result> = (call: Call) => Result | Promise<Result>

export type RpcMethod = { name: string } & (
  | { mode: RpcMode.Unary; handle: Handler<RpcCall, Bytes> }
  | { mode: RpcMode.ClientStream; handle: Handler<RpcStreamingCall, Bytes> }
  | { mode: RpcMode.ServerStream; handle: Handler<RpcCall, ByteStream> }
  | { mode: RpcMode.Bidi; handle: Handler<RpcStreamingCall, ByteStream> }
)

export type RpcErrorCode =
  | 'CANCELLED'
  | 'DEADLINE_EXCEEDED'
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'RESOURCE_EXHAUSTED'
  | 'UNAVAILABLE'
  | 'INTERNAL'

type ErrorKind = 'rpc' | 'call-ids-exhausted'
const rpcErrorsKey = Symbol.for('@ainess/rpc/errors/v1')
const globals = globalThis as typeof globalThis & { [rpcErrorsKey]?: WeakMap<object, ErrorKind> }
const rpcErrors = globals[rpcErrorsKey] ??= new WeakMap()

function errorKind(value: unknown): ErrorKind | undefined {
  return typeof value === 'object' && value !== null ? rpcErrors.get(value) : undefined
}

export class RpcError extends Error {
  constructor(readonly code: RpcErrorCode, message: string = code, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RpcError'
    rpcErrors.set(this, 'rpc')
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    return Function.prototype[Symbol.hasInstance].call(this, value)
      || (this === RpcError && errorKind(value) !== undefined)
  }
}

/** The local connection cannot allocate another outgoing call ID. */
export class RpcCallIdsExhaustedError extends RpcError {
  constructor() {
    super('RESOURCE_EXHAUSTED', 'RPC connection exhausted its call IDs')
    rpcErrors.set(this, 'call-ids-exhausted')
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    return Function.prototype[Symbol.hasInstance].call(this, value)
      || (this === RpcCallIdsExhaustedError && errorKind(value) === 'call-ids-exhausted')
  }
}
