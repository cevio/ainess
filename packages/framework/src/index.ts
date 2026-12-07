import { isTimerDelay } from '@ainess/runtime'
import { waitForSignal } from '@ainess/runtime/abort'
import type { Context, Fiber, Plugin } from '@deepseek-ai/cordis'
import { startApp, type ConfiguredPlugin } from './start.js'
import { readServiceDirectory } from './services.js'

export { defineService, type DefineServiceOptions, type InferService, type ServiceDefinition } from './service.js'

export interface PluginEntry {
  readonly name?: string
  mount(ctx: Context): Fiber
}

type PluginGroup = readonly (PluginEntry | false)[]

export interface AppConfig {
  plugins?: PluginGroup
  services?: string | URL | false
  entries?: PluginGroup
  startupTimeoutMs?: number
}

export interface AppStartOptions {
  signal?: AbortSignal
}

export type AppConfigFactory = (options: Readonly<AppStartOptions>) => AppConfig | PromiseLike<AppConfig>

export interface AppDefinition {
  start(options?: AppStartOptions): Promise<RunningApp>
}

export interface RunningApp {
  readonly ctx: Context
  stop(): Promise<void>
}

declare const register: Context['plugin']

export function use<P extends Plugin>(...args: Parameters<typeof register<P>>): PluginEntry {
  return { name: args[0]?.name, mount: (ctx) => ctx.plugin<P>(...args) }
}

export function defineApp(config: AppConfig | AppConfigFactory): AppDefinition {
  if (typeof config === 'function') {
    return {
      async start({ signal } = {}) {
        const resolved = await resolveConfig(config, signal)
        signal?.throwIfAborted()
        return startApp(readConfig(resolved), signal)
      },
    }
  }
  const plan = readConfig(config)
  return { start: ({ signal } = {}) => startApp(plan, signal) }
}

async function resolveConfig(factory: AppConfigFactory, signal?: AbortSignal): Promise<AppConfig> {
  if (!signal) return factory({})
  signal.throwIfAborted()
  return waitForSignal(new Promise<AppConfig>(resolve => resolve(factory({ signal }))), signal)
}

function readConfig(config: AppConfig) {
  if (!isRecord(config)) throw new TypeError('App config must be an object')
  for (const key of Object.keys(config)) {
    if (key !== 'plugins' && key !== 'services' && key !== 'entries' && key !== 'startupTimeoutMs') {
      throw new TypeError(`Unknown app config option "${key}"`)
    }
  }
  const { startupTimeoutMs } = config
  if (startupTimeoutMs !== undefined && !isTimerDelay(startupTimeoutMs)) {
    throw new RangeError('startupTimeoutMs must be an integer from 1 to 2147483647')
  }
  return {
    plugins: readGroup(config.plugins, 'plugins'),
    services: readServiceDirectory(config.services),
    entries: readGroup(config.entries, 'entries'),
    startupTimeoutMs,
  }
}

function isRecord(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function readGroup(group: PluginGroup | undefined, name: 'plugins' | 'entries'): ConfiguredPlugin[] {
  if (group === undefined) return []
  if (!Array.isArray(group)) throw new TypeError(`${name} must be an array of Cordis plugin entries`)
  const plugins: ConfiguredPlugin[] = []
  for (const [index, entry] of group.entries()) {
    if (entry === false) continue
    const path = `${name}[${index}]`
    const mount = entry?.mount
    if (typeof mount !== 'function') throw new TypeError(`${path} must be a plugin entry or false`)
    const { name: pluginName } = entry
    const label = typeof pluginName === 'string' && pluginName ? `${pluginName} (${path})` : path
    plugins.push({ label, mount: (ctx) => Reflect.apply(mount, entry, [ctx]) })
  }
  return plugins
}
