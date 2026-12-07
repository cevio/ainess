import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { rscClient } from '@ainess/rsc-client'

/** @param {string} directory @param {number} [port] */
export function createShop(directory, port = 0) {
  return defineApp({
    plugins: [
      use(http),
      use(rscClient({ directory, title: '山间茶铺', lang: 'zh-CN' })),
    ],
    entries: [
      use(httpListener, { host: '127.0.0.1', port }),
    ],
  })
}
