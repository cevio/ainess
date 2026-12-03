import type { RpcAddress } from './types.js'

export function isRpcDialAddress(value: unknown): value is RpcAddress {
  if (typeof value !== 'object' || value === null) return false
  const { host, port } = value as Partial<RpcAddress>
  return typeof host === 'string' && host.trim().length > 0 &&
    typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65_535
}

export function rpcAddressKey({ host, port }: RpcAddress): string {
  return JSON.stringify([host, port])
}
