import type { Context } from '@deepseek-ai/cordis'
import { createSite, type WebOptions } from './site.js'

export type { WebManifest } from './manifest.js'
export { renderPage, type WebOptions } from './site.js'

/** Install the build, public files and compiled controllers using the existing HTTP service. */
export function rscClient(options: WebOptions) {
  const { name, inject, apply } = createSite(options)
  return { name, inject, apply: (ctx: Context) => apply(ctx) }
}
