import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'
import { renderPage } from '@ainess/rsc-client'
import Home from '../pages/Home.js'
import { listProducts } from '../services/products.js'

const controller: HttpControllerModule = () => ({
  method: 'GET',
  middlewares: [defineController(async request => {
    const products = await listProducts()
    return renderPage(request, <Home products={products} />)
  })],
})

export default controller
