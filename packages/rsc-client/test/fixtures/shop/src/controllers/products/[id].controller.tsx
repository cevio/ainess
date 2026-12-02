import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'
import { renderPage } from '@ainess/rsc-client'
import ProductDetail from '../../pages/ProductDetail.js'
import { findPublicView } from '../../services/products.js'

const controller: HttpControllerModule = () => ({
  method: 'GET',
  middlewares: [defineController(async (request, { params }) => {
    const product = await findPublicView(params.id)
    if (!product) return request.throw(404, '商品不存在')
    return renderPage(request, <ProductDetail product={product} />)
  })],
})

export default controller
