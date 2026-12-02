import assert from 'node:assert/strict'
import { createElement } from 'react'
import { registerClientReference, renderRscFlight } from '@ainess/rsc/flight/server'

const [, , moduleId, buildId, count] = process.argv
const options = { moduleId, buildId }

if (count === 'abort') {
  const controller = new AbortController()
  const reason = new Error('render stopped')
  const flight = renderRscFlight({ deferred: new Promise(() => {}) }, {
    ...options, signal: controller.signal, onError() {},
  })
  const iterator = flight[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).done, false)
  const pending = iterator.next()
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  await iterator.return?.()
} else {
  const Counter = registerClientReference(() => null, 'control', 'Counter')
  const view = createElement('article', { 'data-module': moduleId },
    createElement(Counter, { bytes: Uint8Array.of(Number(count), 255, 0) }))
  for await (const bytes of renderRscFlight(view, options)) process.stdout.write(bytes)
}
