'use client'

import { restoreRscHtmlScripts } from '@ainess/rsc/html/browser'
import { createElement, type ReactNode, use, useEffect, useRef, useState } from 'react'
import type { hydrateRscNextIsland, mountRscNextIsland } from './browser.js'
import type { RscNextFragment, RscNextNavigationFragment } from './types.js'

const documents = new WeakMap<Document, Promise<void>>()

/** Place around the root layout's html element when ordering the entire Next document. */
export function RscNextDocument({ children }: { readonly children: ReactNode }): ReactNode {
  if (typeof document !== 'undefined') {
    let restored = documents.get(document)
    if (!restored) {
      restored = restoreRscHtmlScripts(document.documentElement)
      documents.set(document, restored)
    }
    use(restored)
  }
  return children
}

export interface RscNextIslandProps {
  readonly fragment: RscNextFragment | RscNextNavigationFragment
  /** An application-owned browser ESM URL exporting the corresponding hydrate or mount function. */
  readonly runtimeUrl: string
  readonly className?: string
}

function IslandRoot({ fragment, runtimeUrl, className }: RscNextIslandProps) {
  const element = useRef<HTMLDivElement>(null)
  const [failure, setFailure] = useState<{ reason: unknown }>()
  useEffect(() => {
    const target = element.current
    if (!target) return
    const lifetime = new AbortController()
    let dispose: (() => void) | undefined
    const mount = async () => {
      const url = new URL(runtimeUrl, target.ownerDocument.baseURI).href
      const runtime = await import(/* webpackIgnore: true */ url) as {
        hydrateRscNextIsland?: typeof hydrateRscNextIsland
        mountRscNextIsland?: typeof mountRscNextIsland
      }
      if (lifetime.signal.aborted) return
      const release = await attach(runtime, target, fragment, lifetime.signal)
      if (lifetime.signal.aborted) release()
      else dispose = release
    }
    void mount().catch(error => {
      if (lifetime.signal.aborted) return
      if ('kind' in fragment) setFailure({ reason: error ?? new Error('RSC navigation failed') })
      else console.error(error)
    })
    return () => {
      lifetime.abort()
      // Unmount the separately owned root after Next finishes its current commit.
      queueMicrotask(() => dispose?.())
    }
  }, [fragment, runtimeUrl])
  if (failure) throw failure.reason
  return createElement('div', {
    ref: element,
    className,
    'data-ainess-rsc': fragment.id,
    ...('html' in fragment && {
      // Next sees the script placeholders first. The island restores and hydrates its own descendants.
      suppressHydrationWarning: true,
      dangerouslySetInnerHTML: { __html: fragment.html },
    }),
  })
}

function attach(
  runtime: { hydrateRscNextIsland?: typeof hydrateRscNextIsland; mountRscNextIsland?: typeof mountRscNextIsland },
  element: HTMLElement, fragment: RscNextIslandProps['fragment'], signal: AbortSignal,
) {
  if ('kind' in fragment) {
    if (typeof runtime.mountRscNextIsland !== 'function') {
      throw new TypeError('The RSC browser runtime must export mountRscNextIsland()')
    }
    return runtime.mountRscNextIsland(element, fragment, signal)
  }
  if (typeof runtime.hydrateRscNextIsland !== 'function') {
    throw new TypeError('The RSC browser runtime must export hydrateRscNextIsland()')
  }
  return runtime.hydrateRscNextIsland(element, fragment, signal)
}

function sameFragment(left: RscNextIslandProps['fragment'], right: RscNextIslandProps['fragment']): boolean {
  return left === right || (left.id === right.id && left.flight === right.flight &&
    ('html' in left ? 'html' in right && left.html === right.html : 'kind' in right) &&
    left.mode === right.mode && left.actionPath === right.actionPath &&
    left.browserBuild?.moduleId === right.browserBuild?.moduleId &&
    left.browserBuild?.buildId === right.browserBuild?.buildId && left.browserBuild?.url === right.browserBuild?.url)
}

/** Hydrates server HTML or mounts navigation Flight in a root owned by the Ainess runtime. */
export function RscNextIsland(props: RscNextIslandProps) {
  const { fragment, runtimeUrl } = props
  const [current, setCurrent] = useState({ fragment, runtimeUrl, generation: 0 })
  if (!sameFragment(fragment, current.fragment) || runtimeUrl !== current.runtimeUrl) {
    // A new fragment gets a new DOM node. Next never rewrites an attached island root's descendants.
    setCurrent({ fragment, runtimeUrl, generation: current.generation + 1 })
    return null
  }
  return createElement(IslandRoot, { ...props, fragment: current.fragment, key: current.generation })
}
