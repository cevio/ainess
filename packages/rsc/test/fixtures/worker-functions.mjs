import { appendFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { workerData } from 'node:worker_threads'
import * as rsc from '../../dist/index.js'
import { createRscFlightFunctionInvoker } from '../../dist/flight/server.js'
import { serveRscWorker } from '../../dist/worker.js'

const counted = createRscFlightFunctionInvoker({
  manifest: { moduleId: 'example', buildId: 'v1', functions: ['count'] },
  functions: new Map([['count', () => Atomics.add(new Int32Array(workerData.count), 0, 1)]]),
})

/** @type {import('../../dist/index.js').RscFunctionInvoker<{viewer:string}>} */
const functions = {
  async invoke({ target, body, context, contentType, signal }) {
    if (target.buildId !== 'v1') throw new rsc.RscFunctionError('BUILD_MISMATCH', 'Worker serves v1')
    if (target.functionId === 'count') return counted.invoke({ target, body, context, contentType, signal })
    if (target.functionId === 'subscribe') return {
      flight: {
        [Symbol.asyncIterator]() {
          Atomics.add(new Int32Array(workerData.count), 1, 1)
          return (async function* () { yield Uint8Array.of(1) })()
        },
      },
      async close() {},
    }
    if (target.functionId === 'late') {
      return {
        flight: (async function* () {
          if (context.viewer === 'after' || context.viewer === 'cleanup-only') yield Uint8Array.of(1)
          if (context.viewer === 'cleanup-only') return
          if (context.viewer === 'ordinary') throw new TypeError('ordinary reader failure')
          throw new rsc.RscFunctionError('INVALID_ARGUMENTS', 'late argument check')
        })(),
        async close() {
          if (context.viewer === 'cleanup-only' || context.viewer === 'both') throw new Error('Worker cleanup failed')
        },
      }
    }
    if (target.functionId !== 'echo') throw new rsc.RscFunctionError('FUNCTION_NOT_FOUND', 'Unknown worker function')
    return {
      flight: (async function* () {
        yield new TextEncoder().encode(`${contentType}:${context.viewer}`)
        for await (const part of body) yield part
        if (context.viewer === 'pause') await delay(20_000, undefined, { signal })
      })(),
      async close() { await appendFile(workerData.logFile, `${context.viewer}:${signal?.aborted}\n`) },
    }
  },
}

serveRscWorker({
  async render() { throw new Error('Render is separate from function invocation') },
}, { functions: workerData.allowFunctions ? functions : undefined })
