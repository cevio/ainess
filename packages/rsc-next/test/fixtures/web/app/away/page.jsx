import nextLink from 'next/link.js'

const Link = /** @type {typeof nextLink.default} */ (/** @type {unknown} */ (nextLink))

export default function Away() {
  return <main>
    <h1>Another Next page</h1>
    <Link href="/" prefetch={false}>Back to modules</Link>
  </main>
}
