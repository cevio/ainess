import { memo, useEffect, useState, type ReactNode } from 'react'

function Layout({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false)
  const [showDelivery, setShowDelivery] = useState(false)
  useEffect(() => setReady(true), [])
  return (
    <div data-shop-layout>
      <header>
        <nav aria-label="茶铺导航"><a href="/">山间茶铺</a></nav>
        <button type="button" disabled={!ready} onClick={() => setShowDelivery(value => !value)}>配送信息</button>
        {showDelivery && <p>工作日发货</p>}
      </header>
      <main>{children}</main>
      <footer>山间茶铺 · 福建</footer>
    </div>
  )
}

export default memo(Layout)
