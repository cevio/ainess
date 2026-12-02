import { readConfigValue, watchConfig } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { micro, microListener } from '@ainess/micro'

export default defineApp({
  startupTimeoutMs: 10_000,
  plugins: {
    micro: use(micro, {
      registry: { host: '127.0.0.1', port: 9900 },
      services: ['billing'],
      controllers: {
        directory: new URL('./rpc/', import.meta.url),
        prefix: 'billing',
        inject: ['billingConfig'],
      },
    }),
    config: use(watchConfig('billingConfig', {
      subscriptions: [
        { namespace: 'billing', paths: [['rpc', 'port']] },
        { namespace: 'shared', paths: [['limits', 'qps']] },
      ],
      parse(snapshot) {
        const port = readConfigValue(snapshot, 'billing', ['rpc', 'port'])
        const qps = readConfigValue(snapshot, 'shared', ['limits', 'qps'])
        if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535
          || typeof qps !== 'number' || qps < 1) {
          throw new TypeError('Invalid billing port or rate limit')
        }
        return { port, qps }
      },
    })),
  },
  entries: {
    rpc: use({
      inject: [...microListener.inject, 'billingConfig'],
      async apply(ctx) {
        await ctx.plugin(microListener, { port: ctx.get('billingConfig').initial.port }).await()
      },
    }),
  },
})
