import { readConfigOptions, switchWithConfig, type ConfigSubscription } from '@ainess/config-center-client'
import type { Plugin } from '@deepseek-ai/cordis'
import { ioredis, type IoredisOptions } from './index.js'
import { redisClientDrains } from './lifecycle.js'

type ConfigOptions = Readonly<Record<string, unknown>>

function isRecord(value: unknown): value is ConfigOptions {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function checkPort(value: unknown, field: string): void {
  if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535)) {
    throw new TypeError(`${field} must be an integer from 1 to 65535`)
  }
}

function checkEndpoint({ host, port }: ConfigOptions, field: string): void {
  if (host !== undefined && !nonEmptyString(host)) throw new TypeError(`${field}.host must be a non-empty string`)
  checkPort(port, `${field}.port`)
}

function checkCallbacks(options: ConfigOptions, fields: readonly string[], nullable: readonly string[]): void {
  for (const name of fields) {
    const callback = options[name]
    const valid = typeof callback === 'function' || (callback === null && nullable.includes(name))
    if (Object.hasOwn(options, name) && !valid) {
      throw new TypeError(`Redis option "${name}" requires application code`)
    }
  }
}

function checkRedisFields(options: ConfigOptions): void {
  checkEndpoint(options, 'Redis')
  const { path, db, sentinels, name } = options
  if (path !== undefined && !nonEmptyString(path)) throw new TypeError('Redis path must be a non-empty string')
  if (db !== undefined && (typeof db !== 'number' || !Number.isSafeInteger(db) || db < 0)) {
    throw new TypeError('Redis db must be a non-negative integer')
  }
  if (sentinels !== undefined) {
    if (!Array.isArray(sentinels) || !sentinels.length || !nonEmptyString(name)) {
      throw new TypeError('Redis Sentinel requires a non-empty sentinels array and name')
    }
    for (const endpoint of sentinels as readonly unknown[]) {
      if (!isRecord(endpoint)) throw new TypeError('Redis Sentinel addresses must be objects')
      checkEndpoint(endpoint, 'Redis Sentinel')
    }
  }
  checkCallbacks(options, [
    'Connector', 'retryStrategy', 'reconnectOnError', 'sentinelRetryStrategy', 'sentinelReconnectStrategy',
  ], ['retryStrategy', 'reconnectOnError'])
}

function validateOptions(options: ConfigOptions): IoredisOptions {
  if (!Object.hasOwn(options, 'startupNodes')) {
    if (Object.hasOwn(options, 'clusterOptions')) throw new TypeError('startupNodes is required for Redis Cluster')
    checkRedisFields(options)
    return options as IoredisOptions
  }

  const { startupNodes, clusterOptions, ...standalone } = options
  if (Object.keys(standalone).length) throw new TypeError('Use clusterOptions for Redis Cluster configuration')
  if (!Array.isArray(startupNodes) || !startupNodes.length) {
    throw new TypeError('Redis Cluster requires a non-empty startupNodes array')
  }
  for (const node of startupNodes as readonly unknown[]) {
    if (typeof node === 'number') checkPort(node, 'Redis Cluster node port')
    else if (isRecord(node)) checkEndpoint(node, 'Redis Cluster node')
    else if (!nonEmptyString(node)) throw new TypeError('Invalid Redis Cluster startup node')
  }
  if (clusterOptions !== undefined) {
    if (!isRecord(clusterOptions)) throw new TypeError('Redis clusterOptions must be an object')
    checkCallbacks(clusterOptions, [
      'clusterRetryStrategy', 'clusterNodeRetryStrategy', 'dnsLookup', 'resolveSrv',
    ], ['clusterRetryStrategy', 'clusterNodeRetryStrategy'])
    if (clusterOptions.redisOptions !== undefined) {
      if (!isRecord(clusterOptions.redisOptions)) {
        throw new TypeError('Redis clusterOptions.redisOptions must be an object')
      }
      checkRedisFields(clusterOptions.redisOptions)
    }
  }
  return options as IoredisOptions
}

export function ioredisFromConfig(
  { namespace, paths }: ConfigSubscription,
): Plugin.Object<Partial<IoredisOptions> | undefined> {
  const location = { namespace, paths: paths.map(path => [...path]) }
  return switchWithConfig(ioredis, {
    serviceKey: 'ioredis',
    subscriptions: [location],
    parse: snapshot => readConfigOptions(snapshot, location),
    resolveOptions: validateOptions,
    beginDrain(client) { redisClientDrains.get(client)?.() },
  })
}
