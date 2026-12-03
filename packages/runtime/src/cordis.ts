import type { Context, Fiber, FiberState } from '@deepseek-ai/cordis'

// Cordis 4.1 exports FiberState as a const enum in its declarations only.
const active: FiberState.ACTIVE = 2
const loading: FiberState.LOADING = 1
const unloading: FiberState.UNLOADING = 5

export type DependencyName = keyof Context & string

export function normalizeInject<Name extends string>(inject: readonly Name[] | undefined, label: string): Name[]
export function normalizeInject(inject: unknown, label: string): string[]
export function normalizeInject(inject: unknown, label: string): string[] {
  if (inject === undefined) return []
  const invalid = () => new TypeError(`${label} must be an array of non-empty service names`)
  if (!Array.isArray(inject)) throw invalid()
  const names: string[] = []
  for (let index = 0; index < inject.length; index++) {
    const name = inject[index]
    if (!Object.hasOwn(inject, index) || typeof name !== 'string' || !name) throw invalid()
    names.push(name)
  }
  return names
}

type IncludesDependency<Inject extends readonly DependencyName[], Name extends DependencyName> =
  Inject extends readonly [infer First, ...infer Rest extends readonly DependencyName[]]
    ? [First] extends [Name] ? true : IncludesDependency<Rest, Name>
    : false

type RequiredDependency<Inject extends readonly DependencyName[]> = {
  [Name in Inject[number]]: IncludesDependency<Inject, Name> extends true ? Name : never
}[Inject[number]]

/** A service is required only when present in every possible inject tuple. */
export type InjectedServices<Inject extends readonly DependencyName[]> = Pick<Context, RequiredDependency<Inject>>
  & Partial<Pick<Context, Exclude<Inject[number], RequiredDependency<Inject>>>>

function fiberOwners(ctx: Context): Set<Fiber> {
  const owners = new Set<Fiber>()
  for (let fiber = ctx.fiber; !owners.has(fiber); fiber = fiber.parent.fiber) owners.add(fiber)
  return owners
}

export function captureFiberScope(ctx: Context) {
  const owners = new Map(Array.from(fiberOwners(ctx), fiber => [fiber, fiber['_runner'].epoch] as const))
  return {
    owns: (fiber: Fiber) => owners.has(fiber),
    isCurrent: () => {
      for (const [fiber, epoch] of owners) {
        if (fiber.uid === null || fiber.state === unloading || fiber['_runner'].epoch !== epoch) return false
      }
      return true
    },
  }
}

export function watchStartupInterruption(ctx: Context, cancel: () => void | Promise<void>): () => void {
  const owners = fiberOwners(ctx)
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

export async function waitForFiberActivation(ctx: Context, startup: Fiber): Promise<void> {
  // Lifecycle events carry the underlying Fiber while ctx.plugin() returns its thenable wrapper.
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
