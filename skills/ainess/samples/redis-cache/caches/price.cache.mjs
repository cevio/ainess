import { defineCache } from '@ainess/ioredis/cache'

export default defineCache('price', {
  inject: ['priceRepository'],
  key: id => id,
  ttlMs: 60_000,
  load(id, { priceRepository }, signal) {
    signal.throwIfAborted()
    return priceRepository.find(id)
  },
})
