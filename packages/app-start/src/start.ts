import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AppDefinition } from '@ainess/framework'
import { watchShutdown } from './shutdown.js'

async function loadApp(location: string): Promise<AppDefinition> {
  try {
    const { default: app }: { default?: AppDefinition } = await import(pathToFileURL(location).href)
    if (typeof app?.start !== 'function') throw new TypeError('Expected a default export from defineApp()')
    return app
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
    const app = await Promise.race([
      loadApp(location),
      startup.shutdown.then(() => { throw startup.signal.reason }),
    ])
    loading = false
    startup.signal.throwIfAborted()
    const running = await holdProcessWhile(() => app.start({ signal: startup.signal }))
    await startup.shutdown
    await holdProcessWhile(() => running.stop())
  } catch (error) {
    if (error !== interrupted) throw error
  } finally {
    startup.dispose()
    process.off('beforeExit', onIdle)
  }
}
