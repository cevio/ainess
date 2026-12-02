import { configPathKey } from './protocol.js'
import type { ConfigDelta, ConfigEntry, ConfigPath, ConfigSnapshot, ConfigWatchRequest } from './protocol.js'

export function configSelections(request: ConfigWatchRequest): ReadonlyMap<string, ReadonlySet<string>> {
  return new Map(request.subscriptions.map(({ namespace, paths }) => [
    namespace, new Set(paths.map(configPathKey)),
  ]))
}

function checkPaths(entries: readonly { path: ConfigPath }[], selected: ReadonlySet<string> | undefined): void {
  if (!selected) throw new TypeError('Configuration message contains an unsubscribed namespace')
  const seen = new Set<string>()
  for (const { path } of entries) {
    const key = configPathKey(path)
    if (!selected.has(key) || seen.has(key)) {
      throw new TypeError('Configuration message contains an unsubscribed or repeated path')
    }
    seen.add(key)
  }
}

function freezeSnapshot(snapshot: ConfigSnapshot): ConfigSnapshot {
  for (const config of snapshot.configs) {
    Object.freeze(config.values)
    Object.freeze(config)
  }
  Object.freeze(snapshot.configs)
  return Object.freeze(snapshot)
}

export function initialSnapshot(
  snapshot: ConfigSnapshot,
  selected: ReadonlyMap<string, ReadonlySet<string>>,
): ConfigSnapshot {
  if (snapshot.configs.length !== selected.size) throw new TypeError('Incomplete configuration snapshot')
  const seen = new Set<string>()
  for (const { namespace, values } of snapshot.configs) {
    if (seen.has(namespace)) throw new TypeError('Repeated configuration namespace')
    seen.add(namespace)
    checkPaths(values, selected.get(namespace))
  }
  return freezeSnapshot(snapshot)
}

export function applyConfigDelta(
  snapshot: ConfigSnapshot,
  delta: ConfigDelta,
  selected: ReadonlyMap<string, ReadonlySet<string>>,
): ConfigSnapshot {
  if (snapshot.epoch !== delta.epoch || delta.revision <= snapshot.revision || !delta.changes.length) {
    throw new TypeError('Unexpected configuration delta version or empty batch')
  }
  checkPaths(delta.changes, selected.get(delta.namespace))
  const configs = snapshot.configs.map((config) => {
    if (config.namespace !== delta.namespace) return config
    const values = new Map(config.values.map((entry) => [configPathKey(entry.path), entry]))
    for (const change of delta.changes) {
      const key = configPathKey(change.path)
      if (change.op === 'delete') values.delete(key)
      else {
        const entry: ConfigEntry = Object.freeze({ path: change.path, value: change.value })
        values.set(key, entry)
      }
    }
    return { namespace: config.namespace, values: [...values.values()] }
  })
  return freezeSnapshot({ ...snapshot, revision: delta.revision, configs })
}
