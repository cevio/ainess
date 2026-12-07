import { defineController } from '@ainess/http'

export default () => ({
  method: 'GET',
  middlewares: [defineController(() => ({ ok: true }))],
})
