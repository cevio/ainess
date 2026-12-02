'use server'

import { getRscRenderContext } from '@ainess/rsc/flight/server'
import { release } from './release.js'

/** @param {string} _previous @param {FormData} form */
export async function saveTitle(_previous, form) {
  const scope = getRscRenderContext()
  const context = /** @type {{ viewer?: string } | undefined} */ (scope?.context)
  const title = form.get('title')
  if (typeof title !== 'string' || !context?.viewer) throw new Error('Missing title or authenticated viewer')
  scope?.signal?.throwIfAborted()
  return `${release} saved ${title} for ${context.viewer}`
}
