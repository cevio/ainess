# @ainess/http-next

业务 WebSocket 可以通过 `websocketHttp` 接入同一个 `httpListener`。在应用的 `plugins` 装配 WebSocket 服务和适配器，在 `entries` 启动提供 `prepare: httpNext(...)` 的 HTTP 监听器。已命中的业务端点优先接管 Upgrade。Next 处理开发态 HMR，以及通过 `shouldForwardUpgrade(request)` 显式交给 Next rewrite 的 WebSocket 请求。其余未接管的 Upgrade 由 HTTP 返回 `404`。打开 Next 页面后验证开发态 HMR 与业务连接。 [共享端口示例](../samples/http-websocket/README.md) · [WebSocket 挂载](websocket.md#运行两种入口)

用 `httpNext(options)` 生成 `httpListener` 的 `prepare`。宿主提供 Next.js、React 和 React DOM。前缀分流时设置 `apiPrefix`，Ainess 按完整 API 路径注册路由，其他路径直接进入 Next.js。页面需要共享 Koa 中间件时，用 `routing: 'koa-first'` 并省略 `apiPrefix`。只有路由未命中、响应尚未被接管且请求流仍可转交时才进入 Next.js。请求体解析放在匹配的 API 路由内。 [Next.js 手册](https://github.com/cevio/ainess/blob/main/packages/http-next/README.md)

## 加入 Next.js

示例需要 `@ainess/http-next`、`@ainess/http`、`@ainess/framework`、`@ainess/cli`、`@deepseek-ai/cordis` 和兼容的 Next.js、React、React DOM。已有应用可在现有 `httpListener` 的选项中使用同样的 `prepare`，并把 `dir` 改为实际 Next.js 项目路径。

HTTP 先绑定 TCP，再初始化 Next。直连时 Next 使用共享监听器的实际地址和端口，包括传入 `port: 0` 时系统分配的端口。反向代理部署在 `httpNext()` 中传入 `publicOrigin`，例如 `https://pages.example.com`，让 Next 请求 URL 使用对外地址。

将布局保存为 `web/app/layout.jsx`。

```jsx
export default function Layout({ children }) {
  return <html lang="en"><body>{children}</body></html>
}
```

将页面保存为 `web/app/page.jsx`。

```jsx
export default function Page() {
  return <main>Ainess and Next.js</main>
}
```

依赖装在应用根目录时，为 `web/next.config.mjs` 声明编译根。使用工作区链接依赖时，编译根也需覆盖链接依赖。

```js
import { fileURLToPath } from 'node:url'

export default {
  turbopack: { root: fileURLToPath(new URL('../', import.meta.url)) },
}
```

将配置保存为 `ainess.config.mjs`。先注册完整的 `/api/health` 路径，再启动共享监听器。

```js
import { fileURLToPath } from 'node:url'
import { defineApp, use } from '@ainess/framework'
import { defineController, http, httpListener } from '@ainess/http'
import { httpNext } from '@ainess/http-next'

export default defineApp({
  plugins: [
    use(http),
    use({
      inject: ['http'],
      apply(ctx) {
        ctx.http.route('GET', '/api/health', defineController(() => ({ ok: true })))
      },
    }),
  ],
  entries: [
    use(httpListener, {
      host: '127.0.0.1',
      port: 3000,
      prepare: httpNext({ dir: fileURLToPath(new URL('./web/', import.meta.url)), apiPrefix: '/api' }),
    }),
  ],
})
```

开发态运行 `NODE_ENV=development pnpm exec ainess start`。请求 `http://127.0.0.1:3000/api/health` 应得到 `{"ok":true}`，请求同端口的 `/` 应看到 `Ainess and Next.js`。验证已有 HTTP 应用时，可以保留原有 `/api` 路由。 [HTTP、Model 和 TypeORM](http.md#运行-httpmodel-和-typeorm)

生产先运行 `pnpm exec next build web`，再运行 `NODE_ENV=production pnpm exec ainess start`。关闭时 HTTP 监听器先排空，再关闭 Next runtime。Next 成功准备的项目路径在同一进程中只能初始化一次。Next 16.4.6 默认的开发态 Turbopack 共用进程级 worker 注册，即使目录不同也应每个开发项目启动独立进程。Next 已缓存的初始化错误需要在新进程恢复。应用在新进程准备替代实例，并决定切换顺序。复用原监听地址时先释放旧监听。使用独立入口时，可等不同内部端口上的新实例就绪再切换。Node 运行时的 Server Component 和 Route Handler 可从 `@ainess/http/request-signal` 导入 `getHttpRequestSignal()`，将断开信号传给下游。 [CLI 启停](cli.md) · [Turbopack 根目录](https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopack#root-directory)

用 `httpFromConfig()` 更新 Ainess 路由时，继续使用本地 `prepare: httpNext(...)`。`httpListenerFromConfig()` 可读取共享监听器的初始地址。地址变更要求重新准备 Next，同项目的候选会被拒绝，原监听继续提供 Ainess 和 Next 响应。部署时通过新进程切换共享地址或 Next 项目选项。 [配置中心 HTTP 入口](http.md)
