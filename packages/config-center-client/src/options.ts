import { readConfigValue, type ConfigSnapshot, type ConfigSubscription, type ConfigValue } from './protocol.js'

export type ConfigRecord = Readonly<Record<string, ConfigValue>>
type OptionOverrides = Readonly<Record<string, unknown>>

export function readConfigOptions(
  snapshot: ConfigSnapshot, { namespace, paths }: ConfigSubscription,
): ConfigRecord {
  if (paths.length === 1) {
    const path = paths[0]
    const value = readConfigValue(snapshot, namespace, path)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new TypeError(`Expected an options object at ${namespace}:${JSON.stringify(path)}`)
    }
    return value as ConfigRecord
  }

  const fields = new Map<string, ConfigValue | undefined>()
  for (const path of paths) {
    // Subscription preparation has already validated the path and its segments.
    const key = path[path.length - 1]
    if (fields.has(key)) throw new TypeError(`Duplicate configuration option "${key}" in ${namespace}`)
    fields.set(key, readConfigValue(snapshot, namespace, path))
  }
  return Object.fromEntries(Array.from(fields).filter((entry): entry is [string, ConfigValue] => entry[1] !== undefined))
}

function isPlainRecord(value: unknown): value is OptionOverrides {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Compare only remote fields that can affect the options for this activation. */
export function unmaskedOptions(remote: ConfigRecord, local: OptionOverrides): ConfigRecord {
  const fields: [string, ConfigValue][] = []
  for (const [key, value] of Object.entries(remote)) {
    const override = Object.hasOwn(local, key) ? local[key] : undefined
    if (override === undefined) fields.push([key, value])
    else if (isPlainRecord(override) && isPlainRecord(value)) {
      const nested = unmaskedOptions(value as ConfigRecord, override)
      if (Object.keys(nested).length) fields.push([key, nested])
    }
  }
  return Object.fromEntries(fields)
}

function overlayOptions(remote: OptionOverrides, local: OptionOverrides): OptionOverrides {
  const fields = new Map(Object.entries(remote))
  for (const [key, value] of Object.entries(local)) {
    if (value === undefined) continue
    const fallback = fields.get(key)
    fields.set(key, isPlainRecord(value) && isPlainRecord(fallback) ? overlayOptions(fallback, value) : value)
  }
  return Object.fromEntries(fields)
}

export function mergeConfigOptions(remote: ConfigRecord, local: OptionOverrides): OptionOverrides {
  return overlayOptions(structuredClone(remote), copyLocalOptions(local))
}

export function copyLocalOptions(options: OptionOverrides): OptionOverrides {
  return copyOptionContainers(options, true)
}

export function copyOptionContainers<T>(options: T, omitUndefined = false): T {
  const copies = new Map<object, object>()
  function copy(value: unknown): unknown {
    const array = Array.isArray(value)
    if (!array && !isPlainRecord(value)) return value
    const prototype: unknown = Object.getPrototypeOf(value)
    if (array && prototype !== Array.prototype && prototype !== null) return value
    const previous = copies.get(value)
    if (previous) return previous
    // Own the option containers while keeping native callbacks and instances intact.
    const result: object = array
      ? Object.setPrototypeOf(new Array(value.length), prototype as object | null)
      : Object.create(prototype as object | null)
    copies.set(value, result)
    for (const [key, item] of Object.entries(value)) {
      if (omitUndefined && !array && item === undefined) continue
      Object.defineProperty(result, key, { value: copy(item), enumerable: true, writable: true, configurable: true })
    }
    return result
  }
  return copy(options) as T
}
