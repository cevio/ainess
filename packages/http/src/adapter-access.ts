import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { HttpHandler, HttpUpgradeHandler } from './listener.js'

export const startListener = Symbol.for('@ainess/http/start-listener/v1')
export const adapterAccess = Symbol.for('@ainess/http/adapter-access/v1')

export type UpgradeTable = Pick<ReadonlyMap<symbol, HttpUpgradeHandler>, 'get' | 'keys' | 'size'>

export interface AdapterListener {
  address(): AddressInfo | null
  refreshUpgrade(): void
}

export interface HttpAdapterAccess {
  identity: object
  handle: HttpHandler
  upgrades: UpgradeTable
  claim(listener: AdapterListener): () => void
  refreshUpgrade(): void
  onUpgradeChange(observer: (id: symbol, registered: boolean) => void): void
}

// The adapter and native provider can be separate installations in one process.
const fallbacks = Symbol.for('@ainess/http/adapter-fallbacks/v1')
const globals = globalThis as typeof globalThis & {
  [fallbacks]?: WeakMap<IncomingMessage, HttpHandler | undefined>
}
export const adapterFallbacks = globals[fallbacks] ??= new WeakMap<IncomingMessage, HttpHandler | undefined>()

export function resolveRouteFallback(request: IncomingMessage, fallback?: HttpHandler): HttpHandler | undefined {
  return adapterFallbacks.has(request) ? adapterFallbacks.get(request) : fallback
}
