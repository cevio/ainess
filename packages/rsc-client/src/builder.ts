export type { WebManifest } from './manifest.js'

/** @deprecated Install and import `@ainess/rsc-site-build` to build a website. */
export async function buildWeb(_options?: unknown): Promise<never> {
  throw new Error(
    "Website builds moved to @ainess/rsc-site-build. Run pnpm add -D @ainess/rsc-site-build and use " +
    "import { buildWeb } from '@ainess/rsc-site-build'.",
  )
}
