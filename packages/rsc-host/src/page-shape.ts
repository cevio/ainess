import type { RscBrowserBuild } from '@ainess/rsc/modules'
import { createElement, Suspense, type ReactNode } from 'react'

export const pageRootId = 'ainess-rsc-root'
export const hostStyleAttribute = 'data-ainess-rsc-style'
export const pagePayloadId = 'ainess-rsc-page'
export const hostImportMapId = 'ainess-rsc-importmap'

export type RscHostLayout = (views: readonly ReactNode[]) => ReactNode

export interface RscHostBrowserBuild extends RscBrowserBuild {}

export interface RscHostPagePayload {
  readonly pagePath?: string
  readonly clientEntry?: string
  readonly slotStyles?: readonly (readonly string[])[]
  readonly mode: 'development' | 'production'
  readonly builds: readonly RscHostBrowserBuild[]
  readonly streams: readonly string[]
  readonly actionPath?: string
  readonly hasComponentScripts?: true
}

export function composePage(views: readonly ReactNode[], layout?: RscHostLayout, fallback: ReactNode = null): ReactNode {
  const slots = views.map((view, index) => createElement(Suspense, { key: index, fallback }, view))
  return layout ? layout(slots) : slots
}
