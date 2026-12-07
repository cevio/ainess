import { fileURLToPath } from 'node:url'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { rscClient } from '@ainess/rsc-client'

export default defineApp({
  services: false,
  plugins: [
    use(http),
    use(rscClient({
      directory: fileURLToPath(new URL('./release/', import.meta.url)),
      title: 'RSC 图书目录',
      lang: 'zh-CN',
    })),
  ],
  entries: [use(httpListener, { host: '127.0.0.1', port: Number(process.env.PORT ?? 3000) })],
})
