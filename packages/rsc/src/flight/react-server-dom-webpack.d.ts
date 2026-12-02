declare module 'react-server-dom-webpack/server.node' {
  import type { Writable } from 'node:stream'

  interface ClientReference {
    readonly id: string
    readonly chunks: readonly string[]
    readonly name: string
    readonly async: boolean
  }

  export function registerClientReference<T extends object>(proxy: T, referenceId: string, exportName: string): T
  export function registerServerReference<T extends (...args: never[]) => unknown>(
    implementation: T, referenceId: string, exportName: null,
  ): T
  export function decodeReply(body: string | FormData, manifest: null): PromiseLike<unknown>

  export function renderToPipeableStream(
    model: unknown,
    manifest: Readonly<Record<string, ClientReference | undefined>>,
    options?: { identifierPrefix?: string; onError?: (error: unknown) => string | void },
  ): { pipe(to: Writable): void; abort(reason?: unknown): void }
}
