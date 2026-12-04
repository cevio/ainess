import { isDeepStrictEqual } from 'node:util'
import { isAnyArrayBuffer, isSharedArrayBuffer } from 'node:util/types'

interface OwnedGraph {
  readonly value: unknown
  readonly nodes: ReadonlySet<object>
}

export interface ParsedSnapshot<T> {
  readonly comparison: unknown
  readonly shared?: OwnedGraph
  read(): Readonly<T>
}

interface CopyState {
  readonly seen: Map<object, object>
  mutable: boolean
  needsComparisonCopy?: boolean
  comparison?: boolean
  shared?: boolean
}

const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype)
const comparisonMetadata = Symbol('config comparison metadata')
const nonEnumerableData = Symbol('non-enumerable configuration data')

function copyBuffer(value: ArrayBufferLike, state: CopyState): ArrayBufferLike {
  const previous = state.seen.get(value)
  if (previous) {
    state.shared = true
    return previous as ArrayBufferLike
  }
  const copy = isSharedArrayBuffer(value) ? new SharedArrayBuffer(value.byteLength) : new ArrayBuffer(value.byteLength)
  new Uint8Array(copy).set(new Uint8Array(value))
  state.seen.set(value, copy)
  state.mutable = true
  return copy
}

function copyView(value: ArrayBufferView, prototype: object, state: CopyState): ArrayBufferView {
  const buffer = state.comparison ? value.buffer : copyBuffer(value.buffer, state)
  if (Buffer.isBuffer(value)) return Buffer.from(buffer, value.byteOffset, value.byteLength)
  if (prototype === DataView.prototype) return new DataView(buffer, value.byteOffset, value.byteLength)
  const Constructor = prototype.constructor as new (
    buffer: ArrayBufferLike, byteOffset: number, length: number,
  ) => ArrayBufferView
  return new Constructor(buffer, value.byteOffset, (value as ArrayBufferView & { length: number }).length)
}

function copyProperties(value: object, copy: object, state: CopyState): void {
  let hidden: object | undefined
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if ('value' in descriptor) {
      descriptor.value = copyValue(descriptor.value, state)
      if (!descriptor.enumerable && !(key === 'length' && Array.isArray(value))) {
        state.needsComparisonCopy = true
        if (state.comparison) {
          // Node ignores non-enumerable properties. Include them only in the private comparison.
          hidden ??= Object.create(null) as object
          Object.defineProperty(hidden, key, { value: descriptor.value, enumerable: true })
        }
      }
    } else if (state.comparison && descriptor.get) {
      const get = descriptor.get
      descriptor.get = () => {
        const result: unknown = get.call(value)
        // Evaluate against the owned snapshot, then reuse the projection of any returned data node.
        return result !== null && typeof result === 'object' ? state.seen.get(result) ?? result : result
      }
    }
    Object.defineProperty(copy, key, descriptor)
  }
  if (hidden) Object.defineProperty(copy, nonEnumerableData, { value: hidden, enumerable: true })
}

function copyValue(value: unknown, state: CopyState): unknown {
  if (value === null || typeof value !== 'object') return value
  const previous = state.seen.get(value)
  if (previous) {
    state.shared = true
    return previous
  }
  const prototype: object | null = Object.getPrototypeOf(value)
  if ((prototype === ArrayBuffer.prototype || prototype === SharedArrayBuffer.prototype) && isAnyArrayBuffer(value)) {
    return state.comparison ? value : copyBuffer(value, state)
  }
  if (ArrayBuffer.isView(value) && prototype && (
    prototype === Buffer.prototype
    || prototype === DataView.prototype
    || Object.getPrototypeOf(prototype) === typedArrayPrototype
  )) {
    const copy = copyView(value, prototype, state)
    state.seen.set(value, copy)
    state.needsComparisonCopy = true
    if (state.comparison) {
      // Node compares the visible bytes, so add the range and full, already-owned buffer.
      Object.defineProperty(copy, comparisonMetadata, { value: [copy.byteOffset, copy.buffer], enumerable: true })
    }
    return copy
  }

  let copy: object
  if (Array.isArray(value)) {
    if (prototype !== Array.prototype && prototype !== null) return value
    copy = prototype === null ? Object.setPrototypeOf([], null) : []
  } else if (prototype === Object.prototype || prototype === null) copy = Object.create(prototype) as object
  else if (prototype === Date.prototype) {
    const time = Date.prototype.getTime.call(value)
    const invalid = Number.isNaN(time)
    copy = new Date(state.comparison && invalid ? 0 : time)
    if (invalid) {
      // Node 22 compares distinct invalid dates as unequal. Tag a valid date only in the comparison.
      state.needsComparisonCopy = true
      if (state.comparison) Object.defineProperty(copy, comparisonMetadata, { value: 'invalid Date', enumerable: true })
    }
  } else if (prototype === Map.prototype) copy = new Map()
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
  if (copy instanceof Map || copy instanceof Set) {
    state.mutable = true
    state.needsComparisonCopy = true
    if (state.comparison) {
      // Node compares collection contents without order but includes enumerable own properties.
      Object.defineProperty(copy, comparisonMetadata, { value: [...copy], enumerable: true })
    }
  } else if (copy instanceof Date) {
    state.mutable = true
  }
  copyProperties(value, copy, state)
  return Object.freeze(copy)
}

function orderedReferences(value: object): readonly unknown[] {
  if (value instanceof Map) return Array.from(Map.prototype.entries.call(value)).flat()
  if (value instanceof Set) return Array.from(Set.prototype.values.call(value))
  return []
}

function ownValue(object: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor && 'value' in descriptor ? descriptor.value : undefined
}

function matchesReferences(left: OwnedGraph, right: OwnedGraph): boolean {
  const pairs = new Map<object, object>()
  const paired = new Set<object>()
  function match(a: unknown, b: unknown): boolean {
    const aOwned = a !== null && typeof a === 'object' && left.nodes.has(a)
    const bOwned = b !== null && typeof b === 'object' && right.nodes.has(b)
    if (!aOwned || !bOwned) return aOwned === bOwned
    const previous = pairs.get(a)
    if (previous) return previous === b
    if (paired.has(b)) return false
    pairs.set(a, b)
    paired.add(b)

    // Views copy standard data only. Avoid walking their numeric properties.
    if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
      return ArrayBuffer.isView(a) && ArrayBuffer.isView(b) && match(a.buffer, b.buffer)
    }
    const aMembers = orderedReferences(a)
    const bMembers = orderedReferences(b)
    if (aMembers.length !== bMembers.length || !aMembers.every((member, index) => match(member, bMembers[index]))) {
      return false
    }
    // Match record edges by their own key so key insertion order cannot affect reference comparison.
    const keys = new Set([...Reflect.ownKeys(a), ...Reflect.ownKeys(b)])
    for (const key of keys) {
      if (!match(ownValue(a, key), ownValue(b, key))) return false
    }
    return true
  }
  return match(left.value, right.value)
}

export function equalParsedSnapshots(left: ParsedSnapshot<unknown>, right: ParsedSnapshot<unknown>): boolean {
  if (!isDeepStrictEqual(left.comparison, right.comparison)) return false
  if (!left.shared || !right.shared) return left.shared === right.shared
  return matchesReferences(left.shared, right.shared)
}

/** Keep owned data for comparison, and copy mutable containers for each application reader. */
export function ownParsedSnapshot<T>(parsed: T): ParsedSnapshot<T> {
  const state: CopyState = { seen: new Map(), mutable: false }
  const value = copyValue(parsed, state) as Readonly<T>
  if (Object.is(parsed, value) && !ArrayBuffer.isView(value)) Object.freeze(value)
  return {
    comparison: state.needsComparisonCopy
      ? copyValue(value, { seen: new Map(), mutable: false, comparison: true })
      : value,
    shared: state.shared ? { value, nodes: new Set(state.seen.values()) } : undefined,
    read: state.mutable
      ? () => copyValue(value, { seen: new Map(), mutable: false }) as Readonly<T>
      : () => value,
  }
}
