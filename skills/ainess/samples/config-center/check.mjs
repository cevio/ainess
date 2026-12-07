import { defineApp, use } from '@ainess/framework'
import { micro } from '@ainess/micro'

const running = await defineApp({
  services: false,
  plugins: [use(micro, { registry: { host: '127.0.0.1', port: 9900 } })],
}).start()

try {
  const response = await running.ctx.micro.request('billing', 'billing.qps')
  console.log(new TextDecoder().decode(response))
} finally {
  await running.stop()
}
