import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { micro, microListener } from '@ainess/micro'

export default defineApp({
  startupTimeoutMs: 10_000,
  plugins: [
    use(micro, {
      registry: { host: '127.0.0.1', port: 9900 },
      services: ['billing'],
      controllers: {
        directory: new URL('./rpc/', import.meta.url),
        prefix: 'billing',
        inject: ['billingSettings'],
      },
    }),
    use(configCenter({ onError: error => console.error(error) })),
  ],
  entries: [
    use({
      name: 'billing-rpc-listener',
      inject: [...microListener.inject, 'billingSettings'],
      async apply(ctx) {
        await ctx.plugin(microListener, { port: ctx.billingSettings.port }).await()
      },
    }),
  ],
})
