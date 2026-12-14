import { createRoot } from 'react-dom/client'
import { createRscBrowserDecoder } from '@ainess/rsc/flight/browser'
import { createRscClientModuleLoader } from '@ainess/rsc/flight/modules'

// The production build imports the same React instance as this test host.
export { useLayoutEffect, useState } from 'react'
export { flushSync } from 'react-dom'
export { jsx, jsxs } from 'react/jsx-runtime'

const container = document.querySelector('main')
if (!container) throw new Error('Missing host container')
const root = createRoot(container)
const { moduleId, buildId, index } = container.dataset
if (!index) throw new Error('Missing browser index')
const decode = createRscBrowserDecoder(createRscClientModuleLoader([{
  moduleId, buildId, load: () => import(index),
}]), { mode: 'production' })

/** @param {string} entry */
async function show(entry) {
  const response = await fetch(`/flight/${moduleId}/${entry}`)
  if (!response.ok || !response.body) throw new Error(`Flight failed: ${response.status}`)
  root.render(await decode(response.body))
}

for (const button of document.querySelectorAll('nav button')) {
  button.addEventListener('click', () => { void show(button.id) })
}
void show('main')
