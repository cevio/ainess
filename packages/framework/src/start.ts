import { addAbortListener } from 'node:events'
import { deadlineAfter, deadlineReached } from '@ainess/runtime'
import { Context, type Fiber, type FiberState } from '@deepseek-ai/cordis'
import type { PluginEntry, RunningApp } from './index.js'
import { loadServices } from './services.js'

// Cordis 4.1 exports FiberState as a const enum in its declarations only.
const active: FiberState.ACTIVE = 2

export interface ConfiguredPlugin {
  readonly label: string
  readonly mount: PluginEntry['mount']
}

interface MountedPlugin {
  readonly label: string
  readonly fiber: Fiber
}

interface StartupConfig {
  readonly plugins: readonly ConfiguredPlugin[]
  readonly services?: string | false
  readonly entries: readonly ConfiguredPlugin[]
  readonly startupTimeoutMs?: number
}

export async function startApp(config: StartupConfig, signal?: AbortSignal): Promise<RunningApp> {
  signal?.throwIfAborted()
  const ctx = new Context()
  const mounted: MountedPlugin[] = []
  const { startupTimeoutMs } = config
  let startup = signal
  let checkStartup = () => signal?.throwIfAborted()
  let timeout: ReturnType<typeof setTimeout> | undefined
  if (startupTimeoutMs !== undefined) {
    const deadlineAt = deadlineAfter(startupTimeoutMs)
    const deadline = new AbortController()
    const timedSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
    startup = timedSignal
    const expire = () => {
      if (!timedSignal.aborted) deadline.abort(timeoutError(startupTimeoutMs, mounted))
    }
    timeout = setTimeout(expire, startupTimeoutMs)
    checkStartup = () => {
      if (deadlineReached(deadlineAt)) expire()
      timedSignal.throwIfAborted()
    }
  }
  let entryScope: Fiber | undefined
  let stopping: Promise<void> | undefined
  const stop = () => stopping ??= Promise.resolve().then(() => disposeApp(ctx, entryScope))

  try {
    const services = config.services === false ? [] : await loadServices(config.services, startup)
    checkStartup()
    for (const plugin of [...config.plugins, ...services]) mounted.push(mountPlugin(ctx, plugin, checkStartup))
    checkStartup()
    if (config.entries.length) {
      entryScope = ctx.plugin({ name: 'app-entries', apply() {} }).ctx.fiber
    }
    while (!mounted.every(isActive)) await waitForActivation(ctx, mounted, checkStartup, startup)
    if (entryScope) {
      for (const entry of config.entries) {
        mounted.push(mountPlugin(entryScope.ctx, entry, checkStartup))
        while (!mounted.every(isActive)) await waitForActivation(ctx, mounted, checkStartup, startup)
      }
    }
    checkStartup()
    return { ctx, stop }
  } catch (error) {
    try {
      await stop()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Application startup and cleanup failed', { cause: error })
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

function isActive({ fiber }: MountedPlugin): boolean {
  return fiber.uid !== null && fiber.state === active
}

function mountPlugin(ctx: Context, { label, mount }: ConfiguredPlugin, checkStartup: () => void): MountedPlugin {
  checkStartup()
  try {
    const fiber = mount(ctx).ctx.fiber
    if (fiber === ctx.fiber || fiber.parent.fiber !== ctx.fiber) {
      throw new TypeError('Expected a child Fiber in this application')
    }
    return { label, fiber }
  } catch (cause) {
    throw new Error(`Failed to mount ${label}`, { cause })
  }
}

async function waitForActivation(
  ctx: Context, plugins: readonly MountedPlugin[], checkStartup: () => void, signal?: AbortSignal,
): Promise<void> {
  checkStartup()
  const byFiber = new Map(plugins.map((item) => [item.fiber, item]))
  let unsubscribeStatus: ReturnType<Context['on']> | undefined
  let unsubscribeDisposal: ReturnType<Context['on']> | undefined
  let abort: ReturnType<typeof addAbortListener> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (plugins.every(isActive)) resolve()
      }
      const disposed = ({ label, fiber }: MountedPlugin) => {
        if (fiber.uid !== null) return false
        reject(new Error(`${label} was disposed during startup`))
        return true
      }
      const observe = (item: MountedPlugin) => {
        if (disposed(item)) return
        void item.fiber.await().then(check, (cause) => reject(new Error(`Failed to start ${item.label}`, { cause })))
      }
      unsubscribeStatus = ctx.on('internal/status', (fiber) => {
        const item = byFiber.get(fiber)
        if (item) observe(item)
      })
      // Disposal can wait for another starting Fiber. Reject before that teardown has to finish.
      unsubscribeDisposal = ctx.on('internal/plugin', (fiber) => {
        const item = byFiber.get(fiber)
        if (item) disposed(item)
      })
      if (signal) abort = addAbortListener(signal, () => reject(signal.reason))
      for (const item of plugins) observe(item)
      check()
    })
  } finally {
    abort?.[Symbol.dispose]()
    await Promise.all([unsubscribeStatus?.(), unsubscribeDisposal?.()])
  }
}

function timeoutError(milliseconds: number, plugins: readonly MountedPlugin[]): Error {
  const waiting = plugins.filter((item) => !isActive(item)).map(({ label, fiber }) => {
    const missing = Object.keys(fiber.inject).filter((name) => fiber.ctx.get(name) === undefined)
    return missing.length ? `${label} (missing ${missing.join(', ')})` : label
  })
  const message = `Application startup timed out after ${milliseconds} ms`
  if (waiting.length) return new Error(`${message} waiting for ${waiting.join(', ')}`)
  const last = plugins.at(-1)
  return new Error(last ? `${message} (last mounted ${last.label})` : message)
}

async function disposeApp(ctx: Context, entryScope?: Fiber): Promise<void> {
  const errors: unknown[] = []
  for (const fiber of entryScope ? [entryScope, ctx.fiber] : [ctx.fiber]) {
    try {
      await fiber.dispose()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Application cleanup failed')
}
