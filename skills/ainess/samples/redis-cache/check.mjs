import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { defineApp, use } from '@ainess/framework'
import { ioredis } from '@ainess/ioredis'
import { caches } from '@ainess/ioredis/cache'
import priceCache from './caches/price.cache.mjs'

const id = randomUUID()
let loads = 0
const running = await defineApp({
  services: false,
  startupTimeoutMs: 5_000,
  plugins: [
    use(ioredis, { host: '127.0.0.1', port: Number(process.env.REDIS_PORT ?? 6379), keyPrefix: 'ainess:sample:' }),
    use(ctx => {
      ctx.provide('priceRepository', {
        find() {
          loads++
          return 42
        },
      })
    }),
    use(caches, { directory: new URL('./caches/', import.meta.url) }),
  ],
  entries: [
    use({
      name: 'check-price',
      inject: ['caches', priceCache.serviceKey],
      async apply(ctx) {
        const prices = ctx.caches.resolve(priceCache)
        const first = await prices.read(id)
        const second = await prices.read(id)
        await prices.invalidate(id)
        assert.equal(first, 42)
        assert.equal(second, 42)
        assert.equal(loads, 1)
      },
    }),
  ],
}).start()

try {
  console.log('42 (1 source read)')
} finally {
  await running.stop()
}
