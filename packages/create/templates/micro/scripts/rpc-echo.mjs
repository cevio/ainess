import { defineApp, use } from '@ainess/framework'
import { micro } from '@ainess/micro'
import microService from '#micro-service' with { type: 'json' }

const client = defineApp({
  services: false,
  plugins: [
    use(micro, {
      registry: {
        host: process.env.REGISTRY_HOST ?? '127.0.0.1',
        port: Number(process.env.REGISTRY_PORT ?? 9900),
      },
    }),
  ],
})
const signal = AbortSignal.timeout(5_000)
const running = await client.start({ signal })
try {
  const input = new TextEncoder().encode(process.argv[2] ?? 'hello')
  const output = await running.ctx.micro.request(microService.name, 'echo', input, { signal })
  console.log(new TextDecoder().decode(output))
} finally {
  await running.stop()
}
