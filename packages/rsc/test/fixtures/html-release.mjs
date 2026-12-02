import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'
import { createRscHtmlOrderTransform, createRscHtmlScriptCollector } from '@ainess/rsc/html'

async function heap() {
  if (!globalThis.gc) throw new Error('Run this fixture with --expose-gc')
  for (let i = 0; i < 3; i++) {
    await setImmediate()
    globalThis.gc()
  }
  return process.memoryUsage().heapUsed
}

/** @param {'completed' | 'collector' | 'abandoned' | 'failed'} mode */
async function measure(mode) {
  const held = []
  async function render() {
    const stream = mode === 'collector'
      ? createRscHtmlScriptCollector({ placeholder: () => '<!--script-->' }).markup
      : createRscHtmlOrderTransform()
    held.push(stream)
    stream.resume()
    if (mode === 'abandoned') {
      const closed = once(stream, 'close')
      stream.write(Buffer.from('<a title="' + 'x'.repeat(224 * 1024)))
      stream.destroy()
      await closed
    } else {
      const done = finished(stream, { cleanup: true })
      const closing = mode === 'failed' ? '' : '</script></body>'
      stream.end(Buffer.from('<body><script>' + 'x'.repeat(768 * 1024) + closing))
      if (mode === 'failed') await done.catch(() => {})
      else await done
    }
  }
  for (let i = 0; i < 12; i++) await render()
  const retained = await heap()
  held.length = 0
  return retained - await heap()
}
const result = {
  completed: await measure('completed'), collector: await measure('collector'),
  abandoned: await measure('abandoned'), failed: await measure('failed'),
}
console.log(JSON.stringify(result))
