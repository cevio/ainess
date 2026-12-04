import { RpcError, type RpcAddress } from './types.js'

const preparedAddresses = new WeakSet<object>()

const invalidAddressMessages = {
  address: 'Expected an RPC address object',
  host: 'Expected host to be a non-blank string',
  port: 'Expected port to be an integer from 1 to 65535',
}

export class InvalidRpcDialAddress extends TypeError {
  constructor(field: keyof typeof invalidAddressMessages) {
    super(invalidAddressMessages[field])
  }
}

function invalidHostOrPort(host: unknown, port: unknown, listen = false): 'host' | 'port' | undefined {
  if (typeof host !== 'string' || (host.trim().length === 0 && !(listen && host === ''))) return 'host'
  if (typeof port !== 'number' || !Number.isInteger(port) || port < (listen ? 0 : 1) || port > 65_535) return 'port'
}

export function validateRpcListenAddress({ host, port }: RpcAddress): void {
  const invalid = invalidHostOrPort(host, port, true)
  if (invalid === 'host') throw new RpcError('INVALID_ARGUMENT', 'Expected an RPC listener host')
  if (invalid === 'port') throw new RpcError('INVALID_ARGUMENT', 'Expected an RPC listener port from 0 to 65535')
}

/** Capture a validated target whose address fields remain stable across dials. */
export function prepareRpcDialAddress(value: unknown): Readonly<RpcAddress> {
  if (typeof value !== 'object' || value === null) throw new InvalidRpcDialAddress('address')
  if (preparedAddresses.has(value)) return value as Readonly<RpcAddress>
  const { host, port } = value as RpcAddress
  const invalid = invalidHostOrPort(host, port)
  if (invalid) throw new InvalidRpcDialAddress(invalid)
  const address = Object.freeze({ host, port })
  preparedAddresses.add(address)
  return address
}

export function rpcAddressKey({ host, port }: RpcAddress): string {
  return JSON.stringify([host, port])
}
