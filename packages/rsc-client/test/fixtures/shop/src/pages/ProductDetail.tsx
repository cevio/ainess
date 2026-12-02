import Quantity from './Quantity.js'
import type { Product } from '../services/products.js'

export default function ProductDetail({ product }: { product: Product }) {
  return (
    <article data-product={product.id}>
      <h1>{product.name}</h1>
      <p>{product.origin}</p>
      <Quantity initial={product.minOrder} />
      <script type="application/json" data-product-json={product.id}>
        {JSON.stringify(product)}
      </script>
    </article>
  )
}
