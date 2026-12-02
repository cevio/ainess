import { appendFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { workerData } from 'node:worker_threads'
import { createRscRenderer, RscRenderError } from '../../dist/renderer.js'
import { serveRscWorker } from '../../dist/worker.js'

if (workerData.startup === 'fail') throw new Error('Worker initialization failed')
if (workerData.startup === 'wait') await delay(10_000)

/** @param {string} event */
async function record(event) {
  await appendFile(workerData.logFile, `${event}\n`)
}

/** @type {import('../../dist/renderer.js').RscRendererOptions<{ id: string, mode?: string }, { reader: string }>} */
const options = {
  manifest: { moduleId: 'notes', buildId: 'v1', entries: ['note', 'summary'] },
  async *render({ target, input, context, signal }) {
    try {
      const condition = process.execArgv.includes('--conditions=react-server') ? 'rsc' : 'default'
      yield new TextEncoder().encode(`${target.entryId}:${input.id}:${context.reader}:${condition}`)
      if (input.mode === 'stream-error') throw new RscRenderError('ENTRY_NOT_FOUND', 'late render entry check')
      if (input.mode === 'exit') process.exit(19)
      if (input.mode === 'wait') await delay(30_000, undefined, { signal })
      yield new Uint8Array([255])
    } finally {
      await record(`released:${input.id}:${signal.aborted}`)
    }
  },
}

const renderer = createRscRenderer(options)
/** @type {typeof renderer} */
const service = {
  async render(request) {
    const rendered = await renderer.render(request)
    if (request.input.mode !== 'unread') return rendered
    return {
      flight: rendered.flight,
      async close() {
        await rendered.close()
        await record('closed:unread')
      },
    }
  },
}
serveRscWorker(service, {
  async dispose() {
    if (workerData.disposal === 'wait') await new Promise(() => {})
    await record('disposed')
  },
})
