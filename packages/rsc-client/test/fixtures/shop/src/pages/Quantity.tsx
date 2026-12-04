'use client'

import React, { useEffect, useId, useState, type ReactNode } from 'react'
import * as compilerRuntime from 'react/compiler-runtime'
import styles from './quantity.module.css'

// React's declarations hide this entry point for consumers. This fixture simulates emitted compiler code.
const { c } = compilerRuntime as unknown as { c(size: number): unknown[] }
const commonJsReact: typeof React = require('react')

export default function Quantity({ initial }: { initial: number }) {
  const cache = c(2)
  const id = useId()
  const [quantity, setQuantity] = useState(initial)
  const [ready, setReady] = useState(false)
  const [preview, setPreview] = useState('')
  useEffect(() => setReady(true), [])
  async function previewQuantity(entry: 'conditional' | 'browser') {
    try {
      if (commonJsReact !== React) throw new Error('The preview must use the site React instance')
      const { default: renderer } = entry === 'conditional'
        ? await import('react-dom/server')
        : await import('react-dom/server.browser')
      const html = await renderer.renderToReadableStream(<p>{`${quantity} 件 · ${entry}`}</p>)
      setPreview(await new Response(html).text())
    } catch (error) {
      setPreview(String(error))
    }
  }
  // This uses the same runtime cache that React Compiler emits for a stable JSX subtree.
  if (cache[0] !== id) {
    cache[0] = id
    cache[1] = <label htmlFor={id}>数量</label>
  }
  return (
    <div className={styles.quantity}>
      {cache[1] as ReactNode}
      <output id={id}>{quantity}</output>
      <button type="button" disabled={!ready} onClick={() => setQuantity(current => current + 1)}>增加数量</button>
      <button type="button" disabled={!ready} onClick={() => void previewQuantity('conditional')}>预览数量</button>
      <button type="button" disabled={!ready} onClick={() => void previewQuantity('browser')}>浏览器预览</button>
      {preview && <pre data-testid="quantity-preview">{preview}</pre>}
    </div>
  )
}
