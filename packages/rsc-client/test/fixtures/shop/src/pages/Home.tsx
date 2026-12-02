import Quantity from './Quantity.js'
import type { Product } from '../services/products.js'

export default function Home({ products }: { products: readonly Product[] }) {
  return (
    <article data-page="home">
      <h1>茶叶目录</h1>
      <ul>
        {products.map(product => (
          <li key={product.id}>
            <a href={`/products/${product.id}`}>{product.name}</a>
          </li>
        ))}
      </ul>
      <Quantity initial={0} />
    </article>
  )
}
