import { createElement, Suspense, type ReactNode } from 'react'

export const pageRootId = 'ainess-rsc-root'
export const hostStyleAttribute = 'data-ainess-rsc-style'
export const pagePayloadId = 'ainess-rsc-page'
export const hostImportMapId = 'ainess-rsc-importmap'

export type RscHostLayout = (views: readonly ReactNode[]) => ReactNode

export interface RscHostBrowserBuild {
  readonly moduleId: string
  readonly buildId: string
  readonly url: string
}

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

export function composePage(views: readonly ReactNode[], layout?: RscHostLayout): ReactNode {
  const slots = views.map((view, index) => createElement(Suspense, { key: index, fallback: null }, view))
  return layout ? layout(slots) : slots
}

export async function waitForSignal<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void task.then(value => {
      signal.removeEventListener('abort', abort)
      resolve(value)
    }, error => {
      signal.removeEventListener('abort', abort)
      reject(error)
    })
  })
}
