import { finished, Readable } from 'node:stream'
import type { ReactNode } from 'react'
import { createDecoder, type RscNodeDecoderSource } from './generated-node.js'
import { cacheModuleLoader, type RscClientModuleLoader } from './loader.js'

export type { RscClientModuleLoader } from './loader.js'

function guardSource(source: Readable): RscNodeDecoderSource {
  return {
    on(...[event, listener]) {
      if (event === 'error') {
        const cleanup = finished(source, { writable: false }, error => {
          cleanup()
          if (error) listener(error)
        })
        return
      }
      if (event === 'end') {
        if (source.readableEnded) queueMicrotask(listener)
        else source.once(event, listener)
        return
      }
      source.on(event, (chunk: Uint8Array) => {
        try {
          listener(chunk)
        } catch (cause) {
          // The stock decoder handles errors from the source but can throw while parsing a data event.
          source.destroy(cause instanceof Error ? cause : new Error('RSC Flight decoding failed', { cause }))
        }
      })
    },
  }
}

export function createRscSsrDecoder(
  loadModule: RscClientModuleLoader,
): (flight: AsyncIterable<Uint8Array>) => PromiseLike<ReactNode> {
  const mode = process.env.NODE_ENV === 'production' ? 'production' : 'development'
  const decoder = createDecoder(cacheModuleLoader(loadModule), mode)
  return flight => {
    const source = flight instanceof Readable ? flight : Readable.from(flight, { objectMode: false })
    const model = decoder.createFromNodeStream(
      guardSource(source), { moduleMap: null, moduleLoading: null, serverModuleMap: null },
    )
    model.then(undefined, () => {
      if (!source.readableEnded) source.destroy()
    })
    return model
  }
}
