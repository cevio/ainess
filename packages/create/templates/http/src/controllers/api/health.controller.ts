import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'
import { getHttpRequestSignal } from '@ainess/http/request-signal'

const health: HttpControllerModule = ctx => ({
  method: 'GET',
  middlewares: [defineController(() => ctx.models.app.status(undefined, {
    caller: null,
    signal: getHttpRequestSignal(),
  }))],
})

export default health
