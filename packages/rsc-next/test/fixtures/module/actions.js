'use server'

import { getRscRenderContext } from '@ainess/rsc/flight/server'
import { title } from './release.js'

/** @param {string} _previous @param {FormData} form */
export async function save(_previous, form) {
  const next = form.get('title')
  const context = /** @type {{ user?: string } | undefined} */ (getRscRenderContext()?.context)
  if (typeof next !== 'string' || !context?.user) throw new TypeError('Expected a title and an authorized viewer')
  return `${title} saved ${next} for ${context.user}`
}
