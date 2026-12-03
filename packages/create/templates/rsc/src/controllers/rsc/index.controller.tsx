import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'
import { renderPage } from '@ainess/rsc-client'
import Home from '../../view/Home.js'

const page: HttpControllerModule = () => ({
  method: 'GET',
  middlewares: [defineController(request => renderPage(request, <Home />))],
})

export default page
