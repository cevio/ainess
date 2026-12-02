import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { setInterval } from 'node:timers/promises'
import { getRscRenderContext } from '@ainess/rsc/flight/server'
import { Suspense } from 'react'

/** @typedef {{ releasePath: string, startedPath?: string, abortedPath?: string }} StreamInput */

/** @param {{ input: StreamInput }} props */
async function Late({ input }) {
  const signal = getRscRenderContext()?.signal
  if (!(signal instanceof AbortSignal)) throw new TypeError('Missing AbortSignal in RSC request context')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
  try {
    if (input.startedPath) await writeFile(input.startedPath, '', { signal: deadline })
    for await (const _ of setInterval(10, undefined, { signal: deadline })) {
      if (existsSync(input.releasePath)) break
    }
  } catch (error) {
    if (input.abortedPath && signal.aborted) await writeFile(input.abortedPath, '')
    throw error
  }
  if (getRscRenderContext()?.signal !== signal) throw new Error('RSC request context was lost during a server await')
  return <p>late server segment</p>
}

/** @param {{ input: StreamInput }} props */
export default function Streaming({ input }) {
  return <section>
    <h1>stream shell</h1>
    <Suspense fallback={<p>waiting</p>}><Late input={input} /></Suspense>
  </section>
}
