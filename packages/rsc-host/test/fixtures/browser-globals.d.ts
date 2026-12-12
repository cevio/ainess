import type { RscHostBrowserRoot } from '@ainess/rsc-host/browser'

declare global {
  interface Window {
    readonly rscHost: RscHostBrowserRoot
    holdEditor?: { release: string; rendered: boolean; ready: Promise<void>; resume(): void }
    sidebarNavigation: Promise<void>
    sidebarFrames: { view: string; style: string; position: string; width: number }[]
    sampleSidebar(): Window['sidebarFrames'][number]
  }
}
