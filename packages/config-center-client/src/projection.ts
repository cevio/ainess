import { configPathKey } from './protocol.js'
import type { ConfigDelta, ConfigEntry, ConfigNamespace, ConfigPath, ConfigSnapshot, ConfigWatchRequest } from './protocol.js'

export function configSelections(request: ConfigWatchRequest): ReadonlyMap<string, ReadonlySet<string>> {
  return new Map(request.subscriptions.map(({ namespace, paths }) => [
    namespace, new Set(paths.map(configPathKey)),
  ]))
}

function indexSelectedPaths<T extends { path: ConfigPath }>(
  entries: readonly T[], selected: ReadonlySet<string>,
): Map<string, T> {
  const indexed = new Map<string, T>()
  for (const entry of entries) {
    const key = configPathKey(entry.path)
    if (!selected.has(key) || indexed.has(key)) {
      throw new TypeError('Configuration message contains an unsubscribed or repeated path')
    }
    indexed.set(key, entry)
  }
  return indexed
}

function orderedValues(selected: ReadonlySet<string>, values: ReadonlyMap<string, ConfigEntry>): ConfigEntry[] {
  const ordered: ConfigEntry[] = []
  for (const key of selected) {
    const value = values.get(key)
    if (value) ordered.push(value)
  }
  return ordered
}

function freezeSnapshot(snapshot: ConfigSnapshot): ConfigSnapshot {
  Object.freeze(snapshot.configs)
  return Object.freeze(snapshot)
}

function freezeNamespace(namespace: string, values: ConfigEntry[]): ConfigNamespace {
  return Object.freeze({ namespace, values: Object.freeze(values) })
}

export function initialSnapshot(
  snapshot: ConfigSnapshot,
  selected: ReadonlyMap<string, ReadonlySet<string>>,
): ConfigSnapshot {
  if (snapshot.configs.length !== selected.size) throw new TypeError('Incomplete configuration snapshot')
  const byNamespace = new Map(snapshot.configs.map(({ namespace, values }) => [namespace, values]))
  if (byNamespace.size !== snapshot.configs.length) throw new TypeError('Repeated configuration namespace')
  const configs = Array.from(selected, ([namespace, paths]) => {
    const values = byNamespace.get(namespace)
    if (!values) throw new TypeError('Configuration message contains an unsubscribed namespace')
    return freezeNamespace(namespace, orderedValues(paths, indexSelectedPaths(values, paths)))
  })
  return freezeSnapshot({ ...snapshot, configs })
}

export function applyConfigDelta(
  snapshot: ConfigSnapshot,
  delta: ConfigDelta,
  selected: ReadonlyMap<string, ReadonlySet<string>>,
): ConfigSnapshot {
  if (snapshot.epoch !== delta.epoch || delta.revision <= snapshot.revision || !delta.changes.length) {
    throw new TypeError('Unexpected configuration delta version or empty batch')
  }
  const paths = selected.get(delta.namespace)
  if (!paths) throw new TypeError('Configuration message contains an unsubscribed namespace')
  const changes = indexSelectedPaths(delta.changes, paths)
  const configs = snapshot.configs.map((config) => {
    if (config.namespace !== delta.namespace) return config
    const values = new Map(config.values.map((entry) => [configPathKey(entry.path), entry]))
    for (const [key, change] of changes) {
      if (change.op === 'delete') values.delete(key)
      else {
        const entry: ConfigEntry = Object.freeze({ path: change.path, value: change.value })
        values.set(key, entry)
      }
    }
    return freezeNamespace(config.namespace, orderedValues(paths, values))
  })
  return freezeSnapshot({ ...snapshot, revision: delta.revision, configs })
}
