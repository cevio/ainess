import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'

const controller: HttpControllerModule = () => ({
  method: 'GET',
  middlewares: [defineController(() => ({ status: 'ready' }))],
})

export default controller
