'use client'

import { useEffect, useId, useState } from 'react'
import styles from './quantity.module.css'

export default function Quantity({ initial }: { initial: number }) {
  const id = useId()
  const [quantity, setQuantity] = useState(initial)
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  return (
    <div className={styles.quantity}>
      <label htmlFor={id}>数量</label>
      <output id={id}>{quantity}</output>
      <button type="button" disabled={!ready} onClick={() => setQuantity(current => current + 1)}>增加数量</button>
    </div>
  )
}
