import { httpFromConfig, httpListenerFromConfig } from '@ainess/http/config-center'
import { Context } from '@deepseek-ai/cordis'
import { use } from '../../framework/dist/index.js'

const ctx = new Context()
const service = httpFromConfig({ namespace: 'http', paths: [['plugin']] })
const listener = httpListenerFromConfig({ namespace: 'http', paths: [['listener']] })

use(service, { controllers: { prefix: '/api' }, router: { maxParamLength: 120 } })
use(listener)
use(listener, { prepare: (_server, handle) => ({ handle }) })
ctx.plugin(service, { controllers: { directory: new URL('./fixtures/controllers/', import.meta.url) } })
ctx.plugin(listener, { shutdownTimeoutMs: 1_000 })
ctx.http.route('GET', '/ready', request => { request.body = 'ok' })
// @ts-expect-error The merged port remains a number.
use(listener, { port: '8080' })
