import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'
import { renderPage } from '@ainess/rsc-client'
import Page from '../page.js'

const controller: HttpControllerModule = () => ({
  method: 'GET',
  middlewares: [defineController(request => renderPage(request, <Page />))],
})

export default controller
