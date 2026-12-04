import { RpcError, rpcPayloadLimit } from '@ainess/rpc'

export const configWatchMethod = 'config.watch'
export const configCenterServiceId = 'config-center'
export const configMessageLimit = 8 * 1024 * 1024

const frameLimit = rpcPayloadLimit()
const lengthBytes = 4
const maxDepth = 64
const maxValueNodes = 200_000
const utf8 = new TextDecoder('utf-8', { fatal: true })

export type ConfigPath = readonly string[]
export type ConfigValue = null | string | boolean | number | readonly ConfigValue[] | ConfigDocument
export interface ConfigDocument {
  readonly [key: string]: ConfigValue
}

export interface ConfigSubscription {
  readonly namespace: string
  readonly paths: readonly ConfigPath[]
}

export interface ConfigWatchRequest {
  readonly subscriptions: readonly ConfigSubscription[]
}

export interface PreparedConfigWatchRequest extends ConfigWatchRequest {
  readonly bytes: Uint8Array
}

export interface ConfigVersion {
  readonly epoch: string
  readonly revision: number
}

export interface ConfigEntry {
  readonly path: ConfigPath
  readonly value: ConfigValue
}

export interface ConfigNamespace {
  readonly namespace: string
  readonly values: readonly ConfigEntry[]
}

export interface ConfigSnapshot extends ConfigVersion {
  readonly type: 'snapshot'
  readonly configs: readonly ConfigNamespace[]
}

export type ConfigChange =
  | ({ readonly op: 'set' } & ConfigEntry)
  | { readonly op: 'delete'; readonly path: ConfigPath }

export interface ConfigDelta extends ConfigVersion {
  readonly type: 'delta'
  readonly namespace: string
  readonly changes: readonly ConfigChange[]
}

export type ConfigMessage = ConfigSnapshot | ConfigDelta | { readonly type: 'heartbeat' }

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected a configuration mapping')
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError('Expected a plain configuration mapping')
  return value as Record<string, unknown>
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Expected a configuration list')
  return value
}

export function parseConfigNamespace(value: unknown): string {
  if (typeof value !== 'string' || !value || value.trim() !== value
    || value === '.' || value === '..' || /[/\\\u0000-\u001f]/u.test(value)) {
    throw new TypeError('Invalid configuration namespace')
  }
  return value
}

function parsePath(value: unknown): ConfigPath {
  const path: unknown[] = Array.isArray(value) && value.length <= maxDepth ? Array.from(value) : []
  if (!path.length || !path.every((segment) => typeof segment === 'string')) {
    throw new TypeError('A configuration path must contain 1 to 64 string segments')
  }
  return Object.freeze(path)
}

export function configPathKey(path: ConfigPath): string {
  return JSON.stringify(path)
}

export function isConfigPathPrefix(prefix: ConfigPath, path: ConfigPath): boolean {
  return prefix.length <= path.length && prefix.every((segment, index) => segment === path[index])
}

export function readConfigPath(value: ConfigValue, path: ConfigPath): ConfigValue | undefined {
  let current: ConfigValue | undefined = value
  for (const segment of path) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, segment)) return undefined
    if (Array.isArray(current) && !/^(0|[1-9]\d*)$/u.test(segment)) return undefined
    current = (current as ConfigDocument)[segment]
  }
  return current
}

export function readConfigValue(snapshot: ConfigSnapshot, namespace: string, path: ConfigPath): ConfigValue | undefined {
  const values = snapshot.configs.find((entry) => entry.namespace === namespace)?.values
  const match = values?.find((entry) => isConfigPathPrefix(entry.path, path))
  return match && readConfigPath(match.value, path.slice(match.path.length))
}

function freezeValue(value: unknown, depth = 0, budget = { nodes: maxValueNodes }): ConfigValue {
  if (depth > maxDepth || --budget.nodes < 0) throw new TypeError('Configuration value is too deeply nested or large')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value)) {
    for (const item of value) freezeValue(item, depth + 1, budget)
    return Object.freeze(value) as readonly ConfigValue[]
  }
  return freezeRecord(record(value), depth, budget)
}

function freezeRecord(object: Record<string, unknown>, depth: number, budget: { nodes: number }): ConfigDocument {
  for (const item of Object.values(object)) freezeValue(item, depth + 1, budget)
  return Object.freeze(object) as ConfigDocument
}

export function parseConfigDocument(value: unknown): ConfigDocument {
  return freezeRecord(record(value), 0, { nodes: maxValueNodes - 1 })
}

function normalizeWatchRequest(value: unknown): ConfigWatchRequest {
  const groups = new Map<string, Map<string, ConfigPath>>()
  for (const group of array(record(value).subscriptions)) {
    const { namespace, paths } = record(group)
    const name = parseConfigNamespace(namespace)
    const selected = array(paths)
    if (selected.length === 0) throw new TypeError('A configuration subscription must contain paths')
    const known = groups.get(name) ?? new Map<string, ConfigPath>()
    groups.set(name, known)
    for (const value of selected) {
      const path = parsePath(value)
      known.set(configPathKey(path), path)
    }
  }
  if (groups.size === 0) throw new TypeError('A configuration watch must contain subscriptions')
  return { subscriptions: Array.from(groups, ([namespace, paths]) => ({ namespace, paths: [...paths.values()] })) }
}

export function prepareConfigWatchRequest(request: ConfigWatchRequest): PreparedConfigWatchRequest {
  const normalized = normalizeWatchRequest(request)
  const bytes = Buffer.from(JSON.stringify(normalized), 'utf8')
  if (bytes.length > rpcPayloadLimit(configWatchMethod)) {
    throw new RpcError('RESOURCE_EXHAUSTED', 'Configuration watch request exceeds the RPC frame limit')
  }
  return { ...normalized, bytes }
}

export function encodeConfigWatchRequest(request: ConfigWatchRequest): Uint8Array {
  return prepareConfigWatchRequest(request).bytes
}

function decodeJson(bytes: Uint8Array): unknown {
  return JSON.parse(utf8.decode(bytes))
}

export function decodeConfigWatchRequest(bytes: Uint8Array): ConfigWatchRequest {
  try {
    return normalizeWatchRequest(decodeJson(bytes))
  } catch (cause) {
    throw new RpcError('INVALID_ARGUMENT', cause instanceof TypeError ? cause.message : 'Invalid configuration request',
      { cause })
  }
}

function parseVersion({ epoch, revision }: Record<string, unknown>): ConfigVersion {
  if (typeof epoch !== 'string' || !epoch || typeof revision !== 'number'
    || !Number.isSafeInteger(revision) || revision < 0) {
    throw new TypeError('Invalid configuration version')
  }
  return { epoch, revision }
}

function parseEntry(entry: Record<string, unknown>): ConfigEntry {
  return Object.freeze({ path: parsePath(entry.path), value: freezeValue(entry.value) })
}

function parseChange(value: unknown): ConfigChange {
  const entry = record(value)
  if (entry.op === 'delete') return { op: entry.op, path: parsePath(entry.path) }
  if (entry.op === 'set') return { op: entry.op, ...parseEntry(entry) }
  throw new TypeError('Invalid configuration change')
}

function parseMessage(value: unknown): ConfigMessage {
  const message = record(value)
  if (message.type === 'heartbeat') return { type: message.type }
  const version = parseVersion(message)
  if (message.type === 'delta') {
    return {
      type: message.type,
      ...version,
      namespace: parseConfigNamespace(message.namespace),
      changes: array(message.changes).map(parseChange),
    }
  }
  if (message.type === 'snapshot') {
    const configs = array(message.configs).map((value) => {
      const { namespace, values } = record(value)
      return { namespace: parseConfigNamespace(namespace), values: array(values).map(entry => parseEntry(record(entry))) }
    })
    return { type: message.type, ...version, configs }
  }
  throw new TypeError('Invalid configuration message type')
}

export function encodeConfigMessage(message: ConfigMessage): Uint8Array {
  const json = JSON.stringify(message)
  const size = Buffer.byteLength(json, 'utf8')
  if (size > configMessageLimit) throw new RpcError('RESOURCE_EXHAUSTED', 'Configuration message exceeds 8 MiB')
  const bytes = Buffer.allocUnsafe(lengthBytes + size)
  bytes.writeUInt32BE(size, 0)
  bytes.write(json, lengthBytes, size, 'utf8')
  return bytes
}

export function* configMessageFrames(bytes: Uint8Array): Iterable<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += frameLimit) yield bytes.subarray(offset, offset + frameLimit)
}

export async function* decodeConfigMessages(frames: AsyncIterable<Uint8Array>): AsyncGenerator<ConfigMessage> {
  let pending: Buffer | undefined
  let received = 0
  for await (const frame of frames) {
    let chunk = frame
    let length = pending?.length
    if (length === undefined) {
      if (chunk.length < lengthBytes) throw new TypeError('Incomplete configuration message length')
      length = Buffer.from(chunk.buffer, chunk.byteOffset, lengthBytes).readUInt32BE(0)
      if (length === 0 || length > configMessageLimit) throw new TypeError('Invalid configuration message length')
      chunk = chunk.subarray(lengthBytes)
      if (chunk.length === length) {
        yield parseMessage(decodeJson(chunk))
        continue
      }
      received = 0
    }
    if (received + chunk.length > length) throw new TypeError('Configuration frame exceeds its message length')
    pending ??= Buffer.allocUnsafe(length)
    pending.set(chunk, received)
    received += chunk.length
    if (received === pending.length) {
      const message = parseMessage(decodeJson(pending))
      pending = undefined
      yield message
    }
  }
  if (pending) throw new TypeError('Incomplete configuration message')
}
