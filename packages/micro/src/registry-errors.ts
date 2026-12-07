import { RpcCallIdsExhaustedError, RpcError } from '@ainess/rpc'
import { isAbortFromSignal } from '@ainess/runtime/abort'

export function isMicroCancellation(error: unknown, signal?: AbortSignal): boolean {
  return !!signal?.aborted && (isAbortFromSignal(error, signal) || error instanceof RpcError
    && error.code === 'CANCELLED' && Object.is(error.cause, signal.reason))
}

export function isTemporaryRegistryError(error: unknown): boolean {
  return error instanceof RpcCallIdsExhaustedError || (error instanceof RpcError &&
    (error.code === 'UNAVAILABLE' || error.code === 'DEADLINE_EXCEEDED'))
}
