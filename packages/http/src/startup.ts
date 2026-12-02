import type { Context, Fiber, FiberState } from '@deepseek-ai/cordis'

// Cordis 4.1 exports FiberState as a const enum in its declarations only.
const active: FiberState.ACTIVE = 2
const loading: FiberState.LOADING = 1

export function watchStartupInterruption(ctx: Context, cancel: () => void | Promise<void>) {
  const owners = new Set<Fiber>()
  for (let fiber = ctx.fiber; !owners.has(fiber); fiber = fiber.parent.fiber) owners.add(fiber)

  const stopDisposal = ctx.on('internal/plugin', (fiber) => {
    if (fiber.uid === null && owners.has(fiber)) return cancel()
  })
  const stopUpdates = [...owners].filter(fiber => fiber.state === loading).map(fiber =>
    fiber.ctx.on('internal/update', (_config, next) => {
      // Cordis can defer the unloading status until the superseded startup finishes.
      const epoch = fiber['_runner'].epoch
      const updating = next()
      if (fiber['_runner'].epoch === epoch) return updating
      return Promise.all([updating, cancel()]).then(() => {})
    }),
  )
  return () => {
    stopDisposal()
    for (const stop of stopUpdates) stop()
  }
}

export async function waitForControllerActivation(ctx: Context, startup: Fiber): Promise<void> {
  // Lifecycle events carry the underlying Fiber, while ctx.plugin() returns a thenable wrapper.
  const { fiber } = startup.ctx
  let unsubscribe: ReturnType<Context['on']> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const observe = () => {
        void fiber.await().then(() => {
          if (fiber.uid === null || fiber.state === active) resolve()
        }, reject)
      }
      unsubscribe = ctx.on('internal/status', (changed) => {
        if (changed === fiber) observe()
      })
      observe()
    })
  } finally {
    await unsubscribe?.()
  }
}
