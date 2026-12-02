import { defineController } from '@ainess/http'

/** @type {import('@ainess/http/controllers').HttpControllerModule} */
export default () => ({ method: 'GET', middlewares: [defineController(() => ({ ok: true }))] })
