import {
  readConfigOptions, switchWithConfig, type ConfigSubscription,
} from '@ainess/config-center-client'
import type { Plugin } from '@deepseek-ai/cordis'
import type { DataSourceOptions } from 'typeorm'
import { typeorm } from './index.js'

const schemaOptions = ['synchronize', 'migrationsRun', 'dropSchema'] as const

type TypeormOptionsOverrides<Options = Parameters<typeof typeorm>[1]> = Options extends {
  readonly replication?: infer Replication
}
  ? Omit<Partial<Options>, 'replication'> & { readonly replication?: Partial<Replication> }
  : Partial<Options>

function readDataSourceOptions(options: Readonly<Record<string, unknown>>): DataSourceOptions {
  const { type, port } = options
  if (typeof type !== 'string' || !type.trim()) throw new TypeError('TypeORM configuration requires a database type')
  const booleanOptions = type === 'postgres' ? [...schemaOptions, 'installExtensions'] : schemaOptions
  for (const key of booleanOptions) {
    if (Object.hasOwn(options, key) && typeof options[key] !== 'boolean') {
      throw new TypeError(`TypeORM option "${key}" must be a boolean`)
    }
  }
  for (const key of ['url', 'host', 'username', 'password']) {
    const value = options[key]
    if (!Object.hasOwn(options, key) || typeof value === 'string') continue
    if (type === 'postgres' && key === 'password' && typeof value === 'function') continue
    throw new TypeError(`TypeORM option "${key}" must be a string`)
  }
  if (Object.hasOwn(options, 'port')
    && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new RangeError('TypeORM option "port" must be an integer from 1 to 65535')
  }
  // TypeORM selects the driver and validates its initialization requirements.
  return { ...options, type } as DataSourceOptions
}

function validateUpdate(options: Readonly<DataSourceOptions>): void {
  const schemaOperation = schemaOptions.find(key => options[key])
  if (schemaOperation) throw new TypeError(`TypeORM option "${schemaOperation}" cannot run during a configuration switch`)

  if (options.type === 'sqljs' && (options.location || (options.autoSave && options.autoSaveCallback))) {
    throw new TypeError('SQL.js options with location or an active autoSaveCallback require a restart')
  }

  const hasEntities = Object.keys(options.entities ?? {}).length > 0
  if (options.type === 'postgres') {
    // PostgreSQL assigns shared driver and process settings before the candidate pool is ready.
    if (options.parseInt8 !== undefined) throw new TypeError('PostgreSQL option "parseInt8" requires a restart')
    if (options.useUTC) throw new TypeError('PostgreSQL option "useUTC" requires a restart')
    if (options.replication) {
      // TypeORM can lose track of an opened replica pool when a parallel connection fails.
      throw new TypeError('PostgreSQL options with replication require a restart')
    }
    if (options.installExtensions !== false
      && (options.installExtensions || hasEntities || options.extensions?.length)) {
      throw new TypeError('TypeORM requires installExtensions: false for this PostgreSQL configuration switch')
    }
  }
  // Oracle changes the process timezone before loading its driver.
  if (options.type === 'oracle' && options.useUTC === true) {
    throw new TypeError('Oracle option "useUTC" requires a restart')
  }
  // Aurora adds entity extensions automatically.
  if (options.type === 'aurora-postgres' && hasEntities) {
    throw new TypeError('TypeORM aurora-postgres cannot switch configuration with automatic entity extension installation')
  }
}

export function typeormFromConfig({ namespace, paths }: ConfigSubscription): Plugin.Object<
  TypeormOptionsOverrides | undefined
> {
  const location = { namespace, paths: structuredClone(paths) }
  return switchWithConfig(typeorm, {
    serviceKey: 'typeorm',
    subscriptions: [location],
    parse: snapshot => readConfigOptions(snapshot, location),
    resolveOptions: readDataSourceOptions,
    validateUpdate,
  })
}
