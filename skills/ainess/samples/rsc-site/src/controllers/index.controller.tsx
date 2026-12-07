import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'
import { renderPage } from '@ainess/rsc-client'
import Catalog from '../pages/Catalog.js'

const controller: HttpControllerModule = () => ({
  method: 'GET',
  middlewares: [defineController(request => renderPage(request, <Catalog />))],
})

export default controller
