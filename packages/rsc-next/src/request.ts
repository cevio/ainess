import { AsyncLocalStorage } from 'node:async_hooks'

export const nextNavigationRequest = new AsyncLocalStorage<boolean>()
