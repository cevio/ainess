import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AppDefinition, RunningApp } from '@ainess/framework'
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
    // Pending injections may leave the event loop idle before any entry starts.
    const keepAlive = setInterval(() => {}, 2_147_483_647)
    let running: RunningApp
    try {
      running = await app.start({ signal: startup.signal })
    } finally {
      clearInterval(keepAlive)
    }
    await startup.shutdown
    await running.stop()
  } catch (error) {
    if (error !== interrupted) throw error
  } finally {
    startup.dispose()
    process.off('beforeExit', onIdle)
  }
}
