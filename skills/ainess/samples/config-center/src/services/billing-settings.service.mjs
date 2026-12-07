import { readConfigValue, subscribeConfig } from '@ainess/config-center-client'
import { defineService } from '@ainess/framework'

export default defineService('billingSettings', subscribeConfig({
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
  setup(_ctx, { config }) {
    return { port: config.initial.port, qps: () => config.latest().qps }
  },
}))
