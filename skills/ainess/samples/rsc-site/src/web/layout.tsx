import type { ReactNode } from 'react'

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <>
      <nav aria-label="主导航"><a href="/">目录首页</a></nav>
      <main>{children}</main>
    </>
  )
}
