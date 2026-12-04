import { observeAbort } from '@ainess/runtime'
import { anchorPrefix, readMarker, tailPrefix } from './markers.js'

// A document can outlive many islands. Neither discarded DOM nodes nor discarded documents are kept alive.
type TailIndex = Map<string, WeakRef<Comment>>
const documents = new WeakMap<Document, TailIndex>()

function comments(root: Node, document: Document, visit: (node: Comment) => void): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) visit(node as Comment)
}

function indexTails(document: Document): TailIndex {
  const index: TailIndex = new Map()
  comments(document, document, node => {
    const key = readMarker(node.data, tailPrefix)
    if (key !== undefined) index.set(key, new WeakRef(node))
  })
  documents.set(document, index)
  return index
}

function locateScript(key: string, index: TailIndex) {
  const markers: Comment[] = []
  const visited = new Set<string>()
  while (!visited.has(key)) {
    visited.add(key)
    const tail = index.get(key)?.deref()
    if (!tail?.isConnected) return
    const next = tail.nextSibling
    markers.push(tail)
    if (next?.nodeType === Node.ELEMENT_NODE && (next as Element).localName === 'script') {
      return { script: next, markers, keys: visited }
    }
    // A listener may order a document that an inner host already ordered.
    const nextKey = next?.nodeType === Node.COMMENT_NODE ? readMarker((next as Comment).data, anchorPrefix) : undefined
    // A loader can remove its own completed script; leave adjacent markup and other tails in place.
    if (nextKey === undefined) return { script: undefined, markers, keys: visited }
    markers.push(next as Comment)
    key = nextKey
  }
}

function documentParsed(document: Document, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      document.removeEventListener('readystatechange', parsed)
      unsubscribe?.()
    }
    const parsed = () => {
      if (document.readyState !== 'loading') { cleanup(); resolve() }
    }
    const unsubscribe = signal && observeAbort(signal, () => { cleanup(); reject(signal.reason) })
    document.addEventListener('readystatechange', parsed)
  })
}

function findAnchors(element: Element) {
  const anchors = new Map<string, Comment>()
  comments(element, element.ownerDocument, node => {
    const key = readMarker(node.data, anchorPrefix)
    if (key !== undefined) anchors.set(key, node)
  })
  return anchors
}

/** Restore already parsed script nodes inside this hydration root without executing them again. */
export async function restoreRscHtmlScripts(element: Element, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const document = element.ownerDocument
  let anchors = findAnchors(element)
  if (anchors.size === 0) return

  // The parser may still be receiving these script tags. Move nodes only after it has finished the document.
  if (document.readyState === 'loading') {
    await documentParsed(document, signal)
    signal?.throwIfAborted()
    // Another caller may have restored these anchors, and the parser may have added new ones.
    anchors = findAnchors(element)
    if (anchors.size === 0) return
  }
  const previous = documents.get(document)
  let index = previous ?? indexTails(document)
  const plan = () => {
    const entries: { anchor: Comment; found: NonNullable<ReturnType<typeof locateScript>> }[] = []
    for (const [key, anchor] of anchors) {
      const found = locateScript(key, index)
      if (!found) return
      entries.push({ anchor, found })
    }
    return entries
  }
  let entries = plan()
  if (previous && !entries) {
    // A host can add new marked fragments to an already indexed document.
    index = indexTails(document)
    entries = plan()
  }
  if (!entries) throw new Error('Missing a deferred RSC component script')
  for (const { anchor, found } of entries) {
    if (found.script) anchor.replaceWith(found.script)
    else anchor.remove()
    for (const marker of found.markers) marker.remove()
    for (const key of found.keys) index.delete(key)
  }
}
