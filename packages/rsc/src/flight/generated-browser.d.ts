import type { ReactNode } from 'react'
import type { RscClientModuleLoader, RscFlightMode } from './loader.js'

export function createDecoder(loadModule: RscClientModuleLoader, mode: RscFlightMode): {
  createFromReadableStream(
    stream: { getReader(): Pick<ReadableStreamDefaultReader<Uint8Array>, 'read'> },
    options?: { callServer: (reference: string, args: unknown[]) => Promise<unknown> },
  ): PromiseLike<ReactNode>
  encodeReply(args: unknown[], options?: { signal?: AbortSignal }): Promise<string | FormData>
}
