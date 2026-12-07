import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'
import { renderPage } from '@ainess/rsc-client'
import Book from '../../pages/Book.js'

const controller: HttpControllerModule = () => ({
  method: 'GET',
  middlewares: [defineController((request, { params }) => {
    if (!params.id) return request.throw(404)
    return renderPage(request, <Book id={params.id} />)
  })],
})

export default controller
