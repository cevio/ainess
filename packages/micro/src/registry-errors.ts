import { RpcCallIdsExhaustedError, RpcError } from '@ainess/rpc'

export function isTemporaryRegistryError(error: unknown): boolean {
  return error instanceof RpcCallIdsExhaustedError || (error instanceof RpcError &&
    (error.code === 'UNAVAILABLE' || error.code === 'DEADLINE_EXCEEDED'))
}
