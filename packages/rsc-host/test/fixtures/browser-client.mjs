import { hydrateRscHostPage } from '@ainess/rsc-host/browser'
import { createElement } from 'react'

Object.assign(window, { rscHost: await hydrateRscHostPage({
  signal: new AbortController().signal,
  resolveLayout: ({ path }) => path === '/article' ? views => createElement('article', null, views) : undefined,
}) })
