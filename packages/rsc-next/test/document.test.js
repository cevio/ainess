import assert from 'node:assert/strict'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { createElement, Suspense, use } from 'react'
import { renderToPipeableStream } from 'react-dom/server'
import { RscNextDocument } from '@ainess/rsc-next/client'

test('the document streams the SSR shell while a child is suspended', { timeout: 2_000 }, async () => {
  let release = () => {}
  const ready = new Promise(resolve => { release = () => resolve('late body') })
  const output = new PassThrough()
  const first = once(output, 'data')
  const complete = text(output)
  function Details() { return createElement('p', null, String(use(ready))) }
  const view = createElement(RscNextDocument, null, createElement('main', null,
    createElement('h1', null, 'Early heading'),
    createElement(Suspense, { fallback: 'Waiting' }, createElement(Details)),
  ))
  const rendering = renderToPipeableStream(view, { onShellReady() { rendering.pipe(output) } })
  try {
    const [shell] = await first
    assert.match(String(shell), /<h1>Early heading<\/h1>/)
    assert.match(String(shell), /Waiting/)
    assert.doesNotMatch(String(shell), /late body/)
  } finally {
    release()
  }
  assert.match(await complete, /<p>late body<\/p>/)
})
