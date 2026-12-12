import React, { type ReactNode } from 'react'
import { hostStyleAttribute } from './page-shape.js'

// Keep the same component boundary from hydration onwards so a refresh preserves its siblings.
function StyledPage({ content, commit }: { content: ReactNode, commit?: () => void }) {
  React.useInsertionEffect(() => commit?.(), [commit])
  return content
}

export function styledPage(content: ReactNode, commit?: () => void) {
  return React.createElement(StyledPage, { content, commit })
}

interface Stylesheet {
  readonly link: HTMLLinkElement
  ready?: Promise<void>
}

type SlotOrder = readonly { paths: readonly string[], preview?: readonly string[] }[]

export interface PreparedStyles {
  readonly sheets: ReadonlySet<Stylesheet>
  readonly ready?: Promise<unknown>
  waitForOrder(slots: SlotOrder): Promise<unknown> | undefined
  skip(): void
}

function canMoveStylesheets(head: HTMLHeadElement) {
  if (typeof head.moveBefore !== 'function') return false
  // Chromium 133–153 exposed moveBefore but lost or refetched external stylesheets.
  // A live capability probe would itself require moving a loaded stylesheet.
  // https://chromium.googlesource.com/chromium/src/third_party/+/f80cd8879397f412fe18f4509dc1f3bc83259725
  const chromium = /Chrom(?:e|ium)\/(\d+)/.exec(navigator.userAgent)
  return !chromium || Number(chromium[1]) >= 154
}

function setMedia(link: HTMLLinkElement, media: string) {
  // Mutating the link attribute can trigger a second fetch even without a move.
  // An initial document link may not yet have a CSSStyleSheet.
  if (link.sheet) link.sheet.media.mediaText = media
  else link.media = media
}

export function ownedStyles(document: Document) {
  const sheets = new Map<string, Stylesheet[]>()
  const movable = canMoveStylesheets(document.head)
  let active = new Set<Stylesheet>()
  let staged = active
  let last: HTMLLinkElement | undefined
  for (const link of document.head.querySelectorAll<HTMLLinkElement>(`link[rel="stylesheet"][${hostStyleAttribute}]`)) {
    const path = link.getAttribute('href')
    if (path) {
      const sheet = { link }
      sheets.set(path, [sheet])
      active.add(sheet)
      last = link
    }
  }
  const end = document.createComment('ainess-rsc-styles')
  document.head.insertBefore(end, last?.nextSibling ?? null)

  function remove(path: string, sheet: Stylesheet) {
    const { link } = sheet
    link.onload = link.onerror = null
    link.remove()
    const copies = sheets.get(path)!.filter(copy => copy !== sheet)
    if (copies.length) sheets.set(path, copies)
    else sheets.delete(path)
  }

  function load(path: string, next: ChildNode) {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.media = 'not all'
    link.setAttribute(hostStyleAttribute, '')
    link.href = path
    const sheet: Stylesheet = { link }
    sheet.ready = new Promise<void>((resolve, reject) => {
      link.onload = () => {
        link.onload = link.onerror = null
        sheet.ready = undefined
        resolve()
      }
      link.onerror = () => {
        remove(path, sheet)
        reject(new Error(`Failed to load RSC stylesheet: ${path}`))
      }
    })
    sheets.set(path, [...(sheets.get(path) ?? []), sheet])
    next.before(link)
    return sheet
  }

  function precedes(link: HTMLLinkElement, next: ChildNode) {
    return Boolean(link.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING)
  }

  // Without moveBefore, reinserting even a loaded link can drop its rules and fetch it again.
  // Work backwards so an out-of-order URL loads at its final position, beside the live copy.
  function positioned(paths: Iterable<string>, prepare: boolean, next: ChildNode = end) {
    const result = new Map<string, Stylesheet>()
    for (const path of [...new Set(paths)].reverse()) {
      let match: Stylesheet | undefined
      for (const sheet of sheets.get(path) ?? []) {
        if (!prepare && sheet.ready) continue
        if (precedes(sheet.link, next) && (!match || precedes(match.link, sheet.link))) match = sheet
      }
      if (!match && prepare) match = load(path, next)
      if (match) {
        result.set(path, match)
        next = match.link
      }
    }
    return result
  }

  // A sibling preview can still roll back. Leave room for either version of that slot,
  // and only omit a URL downstream if an earlier slot will provide it in either case.
  function positionSlots(slots: SlotOrder) {
    const covered = new Set<string>()
    const groups = slots.map(({ paths, preview }) => {
      const variants = preview ? [paths, preview] : [paths]
      const missing = variants.map(list => list.filter(path => !covered.has(path)))
      for (const path of paths) {
        if (!preview || preview.includes(path)) covered.add(path)
      }
      return missing
    })
    const selected = new Set<Stylesheet>()
    let next: ChildNode = end
    for (const variants of groups.reverse()) {
      const anchor = next
      for (const paths of variants) {
        for (const sheet of positioned(paths, true, anchor).values()) {
          selected.add(sheet)
          if (precedes(sheet.link, next)) next = sheet.link
        }
      }
    }
    return selected
  }

  function prepare(entries: Iterable<Stylesheet>): PreparedStyles {
    const selected = new Set<Stylesheet>()
    // A successful refresh can supersede this slot while its original CSS is still loading.
    let skip!: () => void
    const skipped = new Promise<void>(resolve => { skip = resolve })
    function wait(entries: Iterable<Stylesheet>) {
      selected.clear()
      const pending: Promise<void>[] = []
      for (const sheet of entries) {
        selected.add(sheet)
        if (sheet.ready) pending.push(sheet.ready)
      }
      if (pending.length) return Promise.race([Promise.all(pending), skipped])
    }
    return {
      sheets: selected, ready: wait(entries), skip,
      waitForOrder(slots) { return wait(positionSlots(slots)) },
    }
  }

  return {
    movable,
    prepare(slotStyles: readonly (readonly string[])[], refresh?: () => SlotOrder) {
      if (movable) return slotStyles.map(paths => prepare(paths.map(path => sheets.get(path)?.[0] ?? load(path, end))))
      if (refresh) return [prepare(positionSlots(refresh()))]
      const order = positioned(slotStyles.flat(), true)
      return slotStyles.map(paths => prepare(paths.map(path => order.get(path)!)))
    },
    select(paths: Iterable<string>) {
      if (!movable) return new Set(positioned(paths, false).values())
      const result = new Set<Stylesheet>()
      for (const path of paths) result.add(sheets.get(path)![0])
      return result
    },
    stage(paths: Iterable<string>) {
      staged = this.select(paths)
      return staged
    },
    commit(target: Set<Stylesheet>) {
      for (const sheet of active) {
        if (!target.has(sheet)) setMedia(sheet.link, 'not all')
      }
      if (movable) {
        let next: ChildNode = end
        for (const { link } of [...target].reverse()) {
          if (!precedes(link, next)) document.head.moveBefore(link, next)
          next = link
        }
      }
      for (const sheet of target) {
        if (!active.has(sheet)) setMedia(sheet.link, '')
      }
      active = target
    },
    prune(needed: ReadonlySet<Stylesheet>, rollbackPaths?: ReadonlySet<string>) {
      for (const [path, copies] of sheets) {
        for (const sheet of copies) {
          if (active.has(sheet) || staged.has(sheet) || needed.has(sheet)) continue
          if (!sheet.ready && rollbackPaths?.has(path)) continue
          remove(path, sheet)
        }
      }
    },
    dispose() {
      for (const [path, copies] of sheets) {
        for (const sheet of copies) remove(path, sheet)
      }
      active.clear()
      staged.clear()
      end.remove()
    },
  }
}
