import type { RscHostBrowserRoot } from '@ainess/rsc-host/browser'

declare global {
  interface Window {
    readonly rscHost: RscHostBrowserRoot
  }
}
