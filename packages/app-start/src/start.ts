import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AppDefinition, RunningApp } from '@ainess/framework'
import { watchShutdown } from './shutdown.js'

async function loadApp(location: string): Promise<AppDefinition['start']> {
  try {
    const { default: app }: { default?: AppDefinition } = await import(pathToFileURL(location).href)
    const start = app?.start
    if (typeof start !== 'function') throw new TypeError('Expected a default export from defineApp()')
    return (options) => Reflect.apply(start, app, [options])
  } catch (cause) {
    throw new Error(`Failed to load app config ${location}`, { cause })
  }
}

async function holdProcessWhile<T>(work: () => Promise<T>): Promise<T> {
  // Injections and cleanup may be pending without any referenced handles.
  const keepAlive = setInterval(() => {}, 2_147_483_647)
  try {
    return await work()
  } finally {
    clearInterval(keepAlive)
  }
}

export async function startApplication({ configFile, envFile }: { configFile: string, envFile?: string }): Promise<void> {
  if (envFile !== undefined) process.loadEnvFile(resolve(envFile))
  const location = resolve(configFile)
  const interrupted = new Error('Application startup interrupted')
  const startup = watchShutdown(interrupted)
  let loading = true
  const onIdle = () => startup.abort(loading
    ? new Error(`Failed to load app config ${location}: module evaluation did not complete`)
    : interrupted)
  process.once('beforeExit', onIdle)
  try {
    let running: RunningApp
    try {
      const start = await Promise.race([
        loadApp(location),
        startup.shutdown.then(() => { throw startup.signal.reason }),
      ])
      loading = false
      startup.signal.throwIfAborted()
      running = await holdProcessWhile(() => start({ signal: startup.signal }))
    } catch (error) {
      if (error === interrupted) return
      throw error
    }
    await startup.shutdown
    await holdProcessWhile(() => running.stop())
  } finally {
    startup.dispose()
    process.off('beforeExit', onIdle)
  }
}
