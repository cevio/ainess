import { hydrateRscHostPage } from '@ainess/rsc-host/browser'

Object.assign(window, { rscHost: await hydrateRscHostPage({ signal: new AbortController().signal }) })
