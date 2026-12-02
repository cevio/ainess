import type { ReactNode } from 'react'
import type { RscClientModuleLoader, RscFlightMode } from './loader.js'

export interface RscNodeDecoderSource {
  on(...subscription: ['data', (chunk: Uint8Array) => void] | ['error', (error: Error) => void] | ['end', () => void]): void
}

export function createDecoder(loadModule: RscClientModuleLoader, mode: RscFlightMode): {
  createFromNodeStream(
    stream: RscNodeDecoderSource,
    options: { moduleMap: null; moduleLoading: null; serverModuleMap: null },
  ): PromiseLike<ReactNode>
}
