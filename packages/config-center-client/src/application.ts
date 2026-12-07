import { isAbortFromSignal } from '@ainess/runtime/abort'
import { captureFiberScope } from '@ainess/runtime/cordis'
import type { Context, FiberState } from '@deepseek-ai/cordis'
import { equalParsedSnapshots, ownParsedSnapshot, type ParsedSnapshot } from './snapshot.js'
import type { WatchedConfig } from './watch.js'

export interface ConfigApplication<T> {
  readonly current: Readonly<T>
  applyConfig(next: Readonly<T>, change: {
    readonly current: Readonly<T>
    readonly signal: AbortSignal
    commit(): void
  }): void | PromiseLike<void>
  dispose?(): void | PromiseLike<void>
}

export interface SubscriptionSetup<T> {
  readonly config: WatchedConfig<T>
  readonly signal: AbortSignal
  onApplyConfig(application: ConfigApplication<T>): void
}

export interface ApplicationLifetime {
  signal?: AbortSignal
}

const active: FiberState.ACTIVE = 2

export function watchConfigurationRetirement(ctx: Pick<Context, 'fiber' | 'on'>, onRetire?: () => void): AbortSignal {
  const lifetime = new AbortController()
  const scope = captureFiberScope(ctx.fiber.ctx)
  ctx.on('internal/status', (fiber, previous) => {
    // Dependent disposal can delay the provider's effect cleanup.
    if (previous !== active || !scope.owns(fiber) || lifetime.signal.aborted) return
    lifetime.abort()
    onRetire?.()
  })
  return lifetime.signal
}

export function prepareConfigApplication<T>(
  ctx: Pick<Context, 'effect'>, config: WatchedConfig<T>, application: ConfigApplication<T>,
  report: (error: unknown) => void,
  { signal: ownerSignal }: ApplicationLifetime = {},
): () => void {
  const { current, applyConfig, dispose } = application
  if (typeof applyConfig !== 'function' || (dispose !== undefined && typeof dispose !== 'function')) {
    throw new TypeError('Expected applyConfig and an optional dispose function')
  }

  const lifetime = new AbortController()
  const signal = ownerSignal ? AbortSignal.any([ownerSignal, lifetime.signal]) : lifetime.signal
  let applied = ownParsedSnapshot(current)
  let pending: ParsedSnapshot<Readonly<T>> | undefined
  let task: Promise<void> | undefined
  let unsubscribe: (() => void) | undefined

  const drain = async () => {
    try {
      while (pending && !signal.aborted) {
        const candidate = pending
        pending = undefined
        try {
          if (equalParsedSnapshots(applied, candidate)) continue
          let active = true
          try {
            await applyConfig.call(application, candidate.read(), {
              current: applied.read(), signal,
              commit() {
                if (!active) throw new Error('commit() is only available during applyConfig()')
                applied = candidate
              },
            })
            applied = candidate
          } finally {
            active = false
          }
        } catch (error) {
          if (!isAbortFromSignal(error, signal)) report(error)
        }
      }
    } finally {
      task = undefined
    }
  }

  const enqueue = (next: Readonly<T>) => {
    if (signal.aborted) return
    pending = ownParsedSnapshot(next)
    task ??= Promise.resolve().then(drain)
  }

  ctx.effect(() => async () => {
    unsubscribe?.()
    pending = undefined
    lifetime.abort()
    await task
    await dispose?.call(application)
  }, 'config application')

  return () => {
    unsubscribe = config.onChange(enqueue)
    enqueue(config.latest())
  }
}
