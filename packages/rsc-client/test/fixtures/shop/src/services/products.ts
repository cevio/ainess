export interface Product {
  readonly id: string
  readonly name: string
  readonly origin: string
  readonly minOrder: number
}

const products: readonly Product[] = [
  { id: '42', name: '桂花乌龙', origin: '福建安溪', minOrder: 1 },
  { id: '7', name: '茉莉白茶', origin: '福建福鼎', minOrder: 2 },
]

export async function listProducts(): Promise<readonly Product[]> {
  return products
}

export async function findPublicView(id: string | undefined): Promise<Product | undefined> {
  return products.find(product => product.id === id)
}
