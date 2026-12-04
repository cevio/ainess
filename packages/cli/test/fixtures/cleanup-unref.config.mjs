import { setTimeout as delay } from 'node:timers/promises'
import { defineApp, use } from '@ainess/framework'

const app = defineApp({
  plugins: {
    worker: use(ctx => {
      const active = process.env.AINESS_TEST_IDLE === 'true' ? undefined : setInterval(() => {}, 1000)
      ctx.effect(() => async () => {
        clearInterval(active)
        await delay(100, undefined, { ref: false })
        console.log('cleanup completed')
      })
    }),
  },
})

export default {
  /** @param {Parameters<typeof app.start>[0]} options */
  async start(options) {
    const running = await app.start(options)
    console.log('application ready')
    return running
  },
}
