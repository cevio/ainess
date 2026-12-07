import { waitForSignal } from '@ainess/runtime/abort'
import { waitForFiberActivation } from '@ainess/runtime/cordis'
import type { Context, Fiber, Plugin } from '@deepseek-ai/cordis'
import { watchConfigurationRetirement, type SubscriptionSetup } from './application.js'

declare const mount: Context['plugin']
type PluginArguments<P extends Plugin> = Parameters<typeof mount<P>>
export type PluginOptions<P extends Plugin> = PluginArguments<P>[1]

type ServiceValue<Key extends string> = Key extends keyof Context ? Context[Key] : unknown

export interface SwitchTargetOptions<Options, Key extends string> {
  serviceKey: Key
  validateUpdate?: (next: Readonly<Options>) => void | PromiseLike<void>
  preparePublish?: (value: ServiceValue<Key>, signal: AbortSignal) => undefined
  beginDrain?: (value: ServiceValue<Key>) => undefined
  waitForDrain?: (value: ServiceValue<Key>, signal: AbortSignal) => void | PromiseLike<void>
}

interface Candidate<Key extends string> {
  fiber: Fiber
  value: ServiceValue<Key>
}

interface Published<Key extends string> extends Candidate<Key> {
  withdraw: () => void
}

function requireSynchronous(name: 'preparePublish' | 'beginDrain', result: unknown): void {
  if (result !== null && (typeof result === 'object' || typeof result === 'function')
    && typeof (result as { then?: unknown }).then === 'function') {
    void Promise.resolve(result).catch(() => {})
    throw new TypeError(`${name} must return synchronously`)
  }
}

export function switchTarget<P extends Plugin, Key extends string, T>(
  ctx: Context, target: P,
  { serviceKey, validateUpdate, preparePublish, beginDrain, waitForDrain }: SwitchTargetOptions<PluginOptions<P>, Key>,
  resolve: (snapshot: Readonly<T>) => Readonly<PluginOptions<P>>, report: (error: unknown) => void,
): { signal: AbortSignal; setup(options: SubscriptionSetup<T>): Promise<void> } {
  let current: Published<Key> | undefined
  const lifetime = watchConfigurationRetirement(ctx, () => {
    if (!current) return
    try {
      requireSynchronous('beginDrain', beginDrain?.(current.value))
    } catch (error) {
      // A failing drain notification must not interrupt Cordis's dependent teardown.
      report(error)
    }
  })

  async function stage(options: Readonly<PluginOptions<P>>, signal: AbortSignal): Promise<Candidate<Key>> {
    signal.throwIfAborted()
    const isolated = ctx.isolate(serviceKey)
    const args = [target, options] as unknown as PluginArguments<P>
    const fiber = isolated.plugin<P>(...args).ctx.fiber
    try {
      await waitForSignal(waitForFiberActivation(ctx, fiber), signal)
      signal.throwIfAborted()
      if (fiber.uid === null) throw new Error(`${fiber.name} was disposed before activation`)
      const value: ServiceValue<Key> | undefined = isolated.get(serviceKey)
      if (value === undefined) throw new Error(`Plugin did not provide ${serviceKey}`)
      return { fiber, value }
    } catch (error) {
      await fiber.dispose()
      throw error
    }
  }

  async function publish(options: Readonly<PluginOptions<P>>, signal: AbortSignal, commit?: () => void) {
    const candidate = await stage(options, signal)
    const previous = current
    let retired: { provider: Published<Key>, drained: Promise<void> } | undefined
    try {
      signal.throwIfAborted()
      if (preparePublish) {
        requireSynchronous('preparePublish', preparePublish(candidate.value, signal))
        signal.throwIfAborted()
      }
      if (previous) {
        // Calling the disposer withdraws synchronously, then waits for the old consumers.
        current = undefined
        retired = { provider: previous, drained: Promise.resolve(previous.withdraw()) }
        // A service observer can stop the owner while withdrawal is being notified.
        signal.throwIfAborted()
      }
      current = { ...candidate, withdraw: ctx.provide(serviceKey, candidate.value) }
      commit?.()
      if (signal.aborted) requireSynchronous('beginDrain', beginDrain?.(candidate.value))
    } catch (error) {
      if (current?.fiber !== candidate.fiber) await candidate.fiber.dispose()
      throw error
    } finally {
      if (retired) await retire(retired.provider, retired.drained, signal)
    }
  }

  async function retire(provider: Published<Key>, drained: Promise<void>, signal: AbortSignal) {
    try {
      requireSynchronous('beginDrain', beginDrain?.(provider.value))
    } finally {
      await drained
      try {
        await waitForDrain?.(provider.value, signal)
      } finally {
        await provider.fiber.dispose()
      }
    }
  }

  return {
    signal: lifetime,
    async setup({ config, signal, onApplyConfig }: SubscriptionSetup<T>) {
      const initial = config.initial
      onApplyConfig({
        current: initial,
        async applyConfig(next, { signal: updating, commit }) {
          const options = resolve(next)
          updating.throwIfAborted()
          if (validateUpdate) await waitForSignal(Promise.resolve(validateUpdate(options)), updating)
          return publish(options, updating, commit)
        },
      })
      await publish(resolve(initial), AbortSignal.any([signal, lifetime]))
    },
  }
}
