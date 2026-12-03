import type { RscBrowserBuild } from '@ainess/rsc/modules'

export interface RscNextBrowserBuild extends RscBrowserBuild {}

export interface RscNextFragment {
  /** A unique ID within the page, also used as the React identifier prefix for the fragment. */
  readonly id: string
  readonly html: string
  readonly flight: string
  readonly mode: 'development' | 'production'
  readonly browserBuild?: RscNextBrowserBuild
  readonly actionPath?: string
}

export interface RscNextNavigationFragment extends Pick<RscNextFragment, 'id' | 'mode' | 'browserBuild' | 'actionPath'> {
  readonly kind: 'navigation'
  readonly flight: ReadableStream<Uint8Array>
}
