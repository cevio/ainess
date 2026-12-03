import { isAnyArrayBuffer, isSharedArrayBuffer } from 'node:util/types'

export interface ParsedSnapshot<T> {
  readonly value: Readonly<T>
  read(): Readonly<T>
}

interface CopyState {
  readonly seen: Map<object, object>
  mutable: boolean
}

const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype)

function copyBuffer(value: ArrayBufferLike, state: CopyState): ArrayBufferLike {
  const previous = state.seen.get(value)
  if (previous) return previous as ArrayBufferLike
  const copy = isSharedArrayBuffer(value) ? new SharedArrayBuffer(value.byteLength) : new ArrayBuffer(value.byteLength)
  new Uint8Array(copy).set(new Uint8Array(value))
  state.seen.set(value, copy)
  state.mutable = true
  return copy
}

function copyView(value: ArrayBufferView, prototype: object, state: CopyState): ArrayBufferView {
  const buffer = copyBuffer(value.buffer, state)
  if (Buffer.isBuffer(value)) return Buffer.from(buffer, value.byteOffset, value.byteLength)
  if (prototype === DataView.prototype) return new DataView(buffer, value.byteOffset, value.byteLength)
  const Constructor = prototype.constructor as new (
    buffer: ArrayBufferLike, byteOffset: number, length: number,
  ) => ArrayBufferView
  return new Constructor(buffer, value.byteOffset, (value as ArrayBufferView & { length: number }).length)
}

function copyProperties(value: object, copy: object, state: CopyState): void {
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if ('value' in descriptor) descriptor.value = copyValue(descriptor.value, state)
    Object.defineProperty(copy, key, descriptor)
  }
}

function copyValue(value: unknown, state: CopyState): unknown {
  if (value === null || typeof value !== 'object') return value
  const previous = state.seen.get(value)
  if (previous) return previous
  const prototype: object | null = Object.getPrototypeOf(value)
  if ((prototype === ArrayBuffer.prototype || prototype === SharedArrayBuffer.prototype) && isAnyArrayBuffer(value)) {
    return copyBuffer(value, state)
  }
  if (ArrayBuffer.isView(value) && prototype && (
    prototype === Buffer.prototype
    || prototype === DataView.prototype
    || Object.getPrototypeOf(prototype) === typedArrayPrototype
  )) {
    const copy = copyView(value, prototype, state)
    state.seen.set(value, copy)
    return copy
  }

  let copy: object
  if (prototype === Object.prototype || prototype === null) copy = Object.create(prototype) as object
  else if (prototype === Array.prototype) copy = []
  else if (prototype === Date.prototype) copy = new Date(Date.prototype.getTime.call(value))
  else if (prototype === Map.prototype) copy = new Map()
  else if (prototype === Set.prototype) copy = new Set()
  else return value

  state.seen.set(value, copy)
  if (copy instanceof Map) {
    for (const [key, item] of Map.prototype.entries.call(value)) {
      copy.set(copyValue(key, state), copyValue(item, state))
    }
  } else if (copy instanceof Set) {
    for (const item of Set.prototype.values.call(value)) copy.add(copyValue(item, state))
  }
  if (copy instanceof Date || copy instanceof Map || copy instanceof Set) state.mutable = true
  copyProperties(value, copy, state)
  return Object.freeze(copy)
}

/** Keep owned data for comparison, and copy mutable containers for each application reader. */
export function ownParsedSnapshot<T>(parsed: T): ParsedSnapshot<T> {
  const state: CopyState = { seen: new Map(), mutable: false }
  const value = copyValue(parsed, state) as Readonly<T>
  if (Object.is(parsed, value) && !ArrayBuffer.isView(value)) Object.freeze(value)
  return {
    value,
    read: state.mutable
      ? () => copyValue(value, { seen: new Map(), mutable: false }) as Readonly<T>
      : () => value,
  }
}
