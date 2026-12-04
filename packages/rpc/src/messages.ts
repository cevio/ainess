import { Buffer, isUtf8 } from 'node:buffer'
import { isUint8Array } from 'node:util/types'
import { RpcError } from './types.js'
import type { Bytes, RpcErrorCode } from './types.js'
import { EMPTY, FrameType, HEADER_SIZE, MAX_BODY } from './wire.js'
import type { Frame } from './wire.js'

const METHOD_LENGTH_BYTES = 1
const errorCodes = [
  'CANCELLED',
  'DEADLINE_EXCEEDED',
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'RESOURCE_EXHAUSTED',
  'UNAVAILABLE',
  'INTERNAL',
] as const satisfies readonly RpcErrorCode[]

const typedArray = Object.getPrototypeOf(Uint8Array.prototype)
const viewBuffer = Object.getOwnPropertyDescriptor(typedArray, 'buffer')!.get!
const viewOffset = Object.getOwnPropertyDescriptor(typedArray, 'byteOffset')!.get!
const viewLength = Object.getOwnPropertyDescriptor(typedArray, 'byteLength')!.get!
const setBytes = Uint8Array.prototype.set

export function frame(type: FrameType, id: number, body: Buffer = EMPTY, flags = 0): Frame {
  return { type, id, body, flags }
}

export function invalidProtocol(message: string): never {
  throw new RpcError('UNAVAILABLE', message)
}

export function byteBody(data: Bytes, prefix = 0): Buffer {
  if (!isUint8Array(data)) {
    throw new RpcError('INVALID_ARGUMENT', `Expected a byte payload of at most ${MAX_BODY - prefix} bytes`)
  }
  return checkedByteBody(data, prefix)
}

export function checkedByteBody(data: Bytes, prefix = 0): Buffer {
  if (data === EMPTY) return EMPTY
  // Ordinary Buffers already expose the correct view to the socket.
  const standardBuffer = Object.getPrototypeOf(data) === Buffer.prototype && !Object.hasOwn(data, 'length')
  const length: number = standardBuffer ? data.length : viewLength.call(data)
  if (length > MAX_BODY - prefix) {
    throw new RpcError('INVALID_ARGUMENT', `Expected a byte payload of at most ${MAX_BODY - prefix} bytes`)
  }
  if (length === 0) {
    try {
      // The intrinsic distinguishes an empty view from one invalidated by transfer or resize.
      setBytes.call(EMPTY, data)
    } catch (cause) {
      throw new RpcError('INVALID_ARGUMENT', 'RPC payload does not reference an available byte view', { cause })
    }
    return EMPTY
  }
  if (standardBuffer) return data as Buffer
  const backing: ArrayBufferLike = viewBuffer.call(data)
  const offset: number = viewOffset.call(data)
  const prototype = Object.getPrototypeOf(backing)
  if ((prototype === ArrayBuffer.prototype || prototype === SharedArrayBuffer.prototype)
    && !Object.hasOwn(backing, 'byteLength')) {
    return Buffer.from(backing, offset, length)
  }
  // Buffer.from(backing, ...) reads backing.byteLength through the public property.
  return Buffer.from(new Uint8Array(backing, offset, length))
}

export function methodNameLength(name: string): number {
  const length = typeof name === 'string' && name.length <= 0xff ? Buffer.byteLength(name) : 0
  if (length === 0 || length > 0xff || (length !== name.length && /[\ud800-\udfff]/u.test(name))) {
    throw new RpcError('INVALID_ARGUMENT', 'RPC method name must contain 1 to 255 bytes of UTF-8')
  }
  return length
}

export function rpcPayloadLimit(method?: string): number {
  return method === undefined ? MAX_BODY : MAX_BODY - METHOD_LENGTH_BYTES - methodNameLength(method)
}

export function openFrame(id: number, name: string, data: Bytes, flags = 0): Frame {
  const length = methodNameLength(name)
  const offset = METHOD_LENGTH_BYTES + length
  const payload = byteBody(data, offset)
  const packet = Buffer.allocUnsafe(HEADER_SIZE + offset + payload.length)
  const body = packet.subarray(HEADER_SIZE)
  body[0] = length
  body.write(name, METHOD_LENGTH_BYTES, length, 'utf8')
  body.set(payload, offset)
  return { type: FrameType.Open, id, flags, body, packet }
}

export function readOpenBody(body: Buffer): { name: string; data: Buffer } {
  const length = body[0] ?? 0
  const offset = METHOD_LENGTH_BYTES + length
  if (length === 0 || offset > body.length) invalidProtocol('Invalid RPC method name length')
  const name = body.toString('utf8', METHOD_LENGTH_BYTES, offset)
  // Invalid byte sequences decode to U+FFFD, which is also a valid name character.
  if (name.includes('\ufffd') && !isUtf8(body.subarray(METHOD_LENGTH_BYTES, offset))) {
    invalidProtocol('Invalid UTF-8 in RPC method name')
  }
  return { name, data: body.subarray(offset) }
}

export function errorFrame(id: number, error: unknown): Frame {
  let code = -1
  let message = 'RPC handler failed'
  try {
    if (error instanceof RpcError) code = errorCodes.indexOf(error.code)
    if (error instanceof Error) {
      const detail = error.message
      if (typeof detail === 'string') message = detail
    }
  } catch {
    // Thrown errors can expose accessors that fail during serialization.
  }
  const body = Buffer.allocUnsafe(1026)
  body.writeUInt16BE(code < 0 ? errorCodes.length : code + 1)
  const length = body.write(message, 2, 1024)
  return frame(FrameType.Error, id, body.subarray(0, length + 2))
}

export function readError(body: Buffer): RpcError {
  const code = errorCodes[body.readUInt16BE() - 1]
  if (!code) invalidProtocol('Invalid RPC error code')
  return new RpcError(code, body.toString('utf8', 2))
}
