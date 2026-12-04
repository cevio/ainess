import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'
import { getHttpRequestSignal } from '@ainess/http/request-signal'
import type { ModelCall } from '@ainess/model'

type Status = (input: undefined, call: ModelCall) => Promise<unknown>

const health: HttpControllerModule = ctx => ({
  method: 'GET',
  middlewares: [defineController(request => {
    const status: Status | undefined = ctx.get('models.app.status')
    if (typeof status !== 'function') return request.throw(503, 'Example Model unavailable')
    return status(undefined, { caller: null, signal: getHttpRequestSignal() })
  })],
})

export default health
