import nextLink from 'next/link.js'
import { randomUUID } from 'node:crypto'
import { Suspense } from 'react'
import { RscNextIsland } from '@ainess/rsc-next/client'
import { prepareFragments } from 'ainess-rsc-next-fixture'
import { NativeForm } from './native-form.jsx'

export const dynamic = 'force-dynamic'

const Link = /** @type {typeof nextLink.default} */ (/** @type {unknown} */ (nextLink))

/** @param {{ ready: Promise<import('@ainess/rsc-next').RscNextFragment> }} props */
async function Island({ ready }) {
  return <RscNextIsland fragment={await ready} runtimeUrl="/runtime/island.mjs" />
}

export default function Page() {
  const fragments = prepareFragments()
  return <main data-next-render={randomUUID()}>
    <script type="application/ld+json" id="next-article-schema" dangerouslySetInnerHTML={{
      __html: JSON.stringify({ '@context': 'https://schema.org', '@type': 'Article', headline: 'Native article' }),
    }} />
    <h1>Next app with independent RSC modules</h1>
    <Link href="/away" prefetch={false}>Go to another page</Link>
    <NativeForm />
    {fragments.map(({ id, ready }) => <Suspense key={id} fallback={<div aria-busy="true" />}>
      <Island ready={ready} />
    </Suspense>)}
  </main>
}
