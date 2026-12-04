import { AsyncLocalStorage } from 'node:async_hooks'

// The HTTP adapter and the Next server project can resolve separate installations.
const navigationKey = Symbol.for('@ainess/rsc-next/navigation-request/v1')
const globals = globalThis as typeof globalThis & { [navigationKey]?: AsyncLocalStorage<boolean> }

export const nextNavigationRequest = globals[navigationKey] ??= new AsyncLocalStorage<boolean>()
