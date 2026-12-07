# @ainess/http-next

在 `@ainess/http` 的同一个 Node HTTP Server 上提供 Ainess API 和原生 Next.js。适配器使用 `httpListener` 的公开 `prepare` 契约。宿主提供 Next.js `^16.4.6`、React `^19.3.1`、React DOM `^19.3.1` 和需要装配的 Ainess 包。 [HTTP 监听器](../http/README.md#监听与适配器) · [Next.js Custom Server](https://nextjs.org/docs/app/guides/custom-server)

## 快速开始

应用提供 Next.js 项目。要从空目录试用，在应用根目录下创建 `web/app/layout.jsx` 和 `web/app/page.jsx`。下面分别是这两个文件的内容。

```jsx
export default function RootLayout({ children }) {
  return <html lang="en"><body>{children}</body></html>
}
```

```jsx
export default function Page() {
  return <main>Ainess and Next.js</main>
}
```

这个布局的依赖位于应用根目录。在 `web/next.config.mjs` 将 Turbopack 根目录设为应用根。使用工作区链接依赖时，根目录需要包含项目及其链接依赖。 [Turbopack 根目录](https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopack#root-directory)

```js
import { fileURLToPath } from 'node:url'

export default {
  turbopack: { root: fileURLToPath(new URL('../', import.meta.url)) },
}
```

Next.js 按 App Router 约定读取项目文件。上面的 `app/layout.jsx` 默认导出根布局，`app/page.jsx` 默认导出首页，`next.config.mjs` 默认导出项目配置。Next Route Handler 放在 `app/**/route.ts` 或 `app/**/route.js`，按 HTTP 方法命名导出如 `GET`，返回 Web `Response`。Ainess Controller 在另外的 HTTP 服务中装配，使用 `*.controller.js` 或 `*.controller.mjs` 默认导出工厂。 [HTTP Controller 文件](../http/README.md#按目录装配-controller)

例如在 `web/app/api/next-health/route.js` 中注册由 Next 处理的 `GET /api/next-health`。

```js
export function GET() {
  return Response.json({ ok: true })
}
```

### 使用固定参数

应用安装 `@ainess/http-next`、`@ainess/framework`、`@ainess/cli`、`@ainess/http` 和兼容的 `@deepseek-ai/cordis`，在根目录创建 `ainess.config.mjs`。API 路由在挂载监听器前注册，`httpNext()` 交给 `httpListener` 的 `prepare`。

```js
import { fileURLToPath } from 'node:url'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { httpNext } from '@ainess/http-next'

export default defineApp({
  plugins: [
    use(http),
    use({
      inject: ['http'],
      apply(ctx) {
        ctx.http.route('GET', '/-/health', (request) => {
          request.body = { ok: true }
        })
      },
    }),
  ],
  entries: [
    use(httpListener, {
      host: '127.0.0.1',
      port: 3000,
      prepare: httpNext({ dir: fileURLToPath(new URL('./web/', import.meta.url)), apiPrefix: '/-' }),
    }),
  ],
})
```

在应用目录运行 `NODE_ENV=development pnpm exec ainess start`。`GET http://127.0.0.1:3000/` 应得到 Next.js 页面，`GET http://127.0.0.1:3000/-/health` 应得到 `{"ok":true}`。使用原生 Cordis 时，同样可以把这个 `prepare` 传给 `ctx.plugin(httpListener, options)` 并等待监听 Fiber 就绪。 [启动命令](../cli/README.md) · [应用装配](../framework/README.md)

### 从配置中心装配 HTTP

配置中心由 HTTP 包的可选适配器接入。将 `httpNext()` 返回的 `prepare` 与 Next 项目选项留在应用代码，将 HTTP 路由选项和首次监听地址放在配置中心。在已监听 `127.0.0.1:9910` 的配置中心里添加 `http.config.yaml`。 [配置中心启动](../config-center-server/README.md#启动)

```yaml
plugin:
  router: { ignoreTrailingSlash: true }
listener:
  host: 127.0.0.1
  port: 3000
```

```js
import { fileURLToPath } from 'node:url'
import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { httpFromConfig, httpListenerFromConfig } from '@ainess/http/config-center'
import { httpNext } from '@ainess/http-next'

export default defineApp({
  plugins: [
    use(configCenter({ address: { host: '127.0.0.1', port: 9910 } })),
    use(httpFromConfig({ namespace: 'http', paths: [['plugin']] })),
    use({
      inject: ['http'],
      apply(ctx) {
        ctx.http.route('GET', '/-/health', (request) => {
          request.body = { ok: true }
        })
      },
    }),
  ],
  entries: [
    use(httpListenerFromConfig({ namespace: 'http', paths: [['listener']] }), {
      prepare: httpNext({ dir: fileURLToPath(new URL('./web/', import.meta.url)), apiPrefix: '/-' }),
    }),
  ],
})
```

沿用固定参数示例的启动命令和验证 URL。若只需要热更新 Ainess 路由，保留主入口的 `httpListener`，仅使用 `httpFromConfig()`。共享端口或 Next 项目设置的变更通过新进程切换。应用也可把 WebSocket 服务和 `websocketHttp` 放进同一组 `plugins`，复用 `entries` 中的 HTTP 监听器。未挂 Next 的共享示例支持原地换地址。为监听器加上 Next 后，仍按 Next 的进程级生命周期切换。 [HTTP 装配与本地覆盖](../http/README.md#从配置中心装配) · [共享 WebSocket 示例](../../skills/ainess/samples/http-websocket/README.md)

## 选项与分流

从 `@ainess/http-next` 导入 `httpNext(options: HttpNextOptions | HttpNextKoaFirstOptions): HttpPrepare` 及两种选项类型。

`httpNext()` 同步检查选项并返回适配器函数，监听器启动时以 `(server, handleHttp, signal?, bind?)` 调用它。初始化成功后返回 `Promise<PreparedHttp>`，其中 `handle` 处理原生 HTTP 请求，`onUpgrade` 处理合适的升级请求，`dispose` 关闭 Next 实例。Koa 优先模式还提供 `onRouteMiss`。无效的路由模式、前缀、对外 origin 或升级回调类型在调用 `httpNext()` 时抛出 `TypeError`。绑定或初始化失败由监听 Fiber 的 `await()` 传播。 [HttpPrepare 契约](../http/README.md#监听与适配器)

| 选项 | 行为 |
| --- | --- |
| `dir?: string` | Next.js 项目路径，默认 `process.cwd()`。应用放在子目录时传绝对路径或明确管理工作目录。 |
| `dev?: boolean` | 是否启用开发态，默认 `process.env.NODE_ENV === 'development'`。 |
| `publicOrigin?: string` | 反向代理对外提供的 HTTP 或 HTTPS 源站，例如 `https://pages.example.com:8443`。应只包含协议、主机和可选端口。省略时使用共享 HTTP 监听器的实际地址和端口。 |
| `shouldForwardUpgrade?: (request: IncomingMessage) => boolean` | 应用同步声明哪些其余 WebSocket 请求由 Next rewrite 接管。省略时 Next 只接管开发态 HMR。回调返回非布尔值时抛出 `TypeError`，该升级连接由 HTTP 关闭。 |
| `HttpNextOptions` | `routing` 默认 `'prefix'`，`apiPrefix` 必填。API 前缀下的请求由 Ainess 处理，其余直接进入 Next.js。 |
| `HttpNextKoaFirstOptions` | `routing: 'koa-first'`，省略 `apiPrefix`，混用时立即抛出 `TypeError`。Koa 先处理，由它判断是否回退 Next.js。 |

**前缀分流**适合 API 有独立命名空间的应用。`apiPrefix` 由一个或多个以 `/` 分隔的非空路径段构成，段内可用字母、数字、下划线、连字符和 `~`，结尾省略 `/`。例如 `/-` 和 `/-/health` 进入 Ainess，`/-extra` 进入 Next.js。匹配依据是原始请求路径，忽略查询字符串。Ainess 路由注册完整路径，如 `/-/health`。此模式直接将页面流量交给 Next.js，命中前缀后的业务响应和 404 由 Ainess 负责。

**Koa 优先**适合页面和 API 共享 Koa 中间件。将 `prepare` 传为 `httpNext({ dir, routing: 'koa-first' })`，由 Koa 先处理。路由未命中、响应未被接管且原始请求流仍可转交时，才交给 Next.js。匹配路由和业务显式产生的 404 留在 Koa。把请求体解析放进匹配的 API 路由中，Next.js 的 Server Action 与 Route Handler 就能读取原始请求流。 [回退和监听契约](../http/README.md#监听与适配器)

## 开发与生产

- HTTP 的 `httpFromConfig()` 可以原地更新 Ainess Controller 和路由，应用继续给监听器提供固定的 `prepare: httpNext(...)`。`httpListenerFromConfig()` 也可在启动时读取共享监听地址，运行期改地址会重新准备 Next。同一项目的候选准备会被拒绝，旧地址继续服务。需要更新共享监听地址、`dir`、`dev` 或 `publicOrigin` 时，在新进程启动并切换入口。 [HTTP 配置中心入口](../http/README.md#从配置中心装配)
- HTTP 先绑定端口，再初始化 Next。直连时适配器用实际地址初始化 Next，端口 `0` 采用系统分配的值。通配监听地址使用 `localhost` 生成 URL，Next 也会把回环 IP 规范化为 `localhost`。反向代理部署显式传入 `publicOrigin`。适配器用它配置 Next 请求 URL，以及交给 Next 的 `X-Forwarded-Proto`、`X-Forwarded-Host` 和 `X-Forwarded-Port`，使浏览器发往对外地址的同源 Server Action 使用相同的地址。保持 Next 的 `experimental.trustHostHeader` 为默认值，以使用适配器配置的地址。
- 包装 `httpNext()` 时用 `(...args) => prepareNext(...args)` 转发绑定能力。仅转发前三个参数且传入尚未绑定的 Server 时，沿用 Next 的默认地址。`publicOrigin` 也可用于这样的包装。
- HTTP 在 `next.prepare()` 完成后开始处理业务请求。若初始化期间取消，HTTP 结束等待并关闭已绑定的端口，Next 初始化返回时回收该实例。Next.js 管理 App Router、RSC、Server Actions、静态资源与 HMR。Next 在首次处理自己的 HTTP 请求时注册原生 Upgrade 回调。通过 `websocketHttp` 装配的业务 WebSocket 优先接管连接。同端口上的开发态 HMR 使用 Next 已加载的 `basePath` 或 `assetPrefix`，其余未接管的 Upgrade 由 HTTP 返回 `404`。 [WebSocket 挂载](../websocket/README.md#挂载到-http)
- 同一个 Node.js 进程内，`httpNext()` 按 Next 使用的绝对项目路径协调初始化。同一路径正在准备或已成功准备时，再次初始化会直接报错。端口绑定失败时，释放占用端口后可在原进程重试。Next 准备失败时适配器也会释放项目路径，Next 已缓存的错误需要修正配置后在新进程启动。Next 成功准备后，路径占用持续到进程退出，包括正常停止或随后的启动取消。
- 停止应用时由 HTTP 先排空并关闭连接，再关闭 Next runtime。Next 16.4.6 默认的开发态 Turbopack 在进程内共用 worker 注册，即使项目目录不同，第二次准备也会遇到 `Worker creator already registered`。开发时每个项目使用独立进程。生产替换同一项目也在新进程启动，切换顺序由应用决定。直接复用同一监听地址时，先等旧监听释放。由独立入口分发请求时，可在不同内部端口启动新实例，等它就绪后切换入口，再排空旧实例。`ainess start` 收到退出信号后等待监听器和根 Fiber 清理再退出。
- 生产前先构建实际项目。快速开始中的 `web` 目录可在应用根运行 `pnpm exec next build web`，然后用 `NODE_ENV=production pnpm exec ainess start` 启动。
- 使用同一 Node 运行环境的 Server Component 或 Route Handler 时，可把 `getHttpRequestSignal()` 传给支持取消的调用。该入口来自 `@ainess/http/request-signal`，由共享监听器建立请求上下文。 [请求取消](../http/README.md#请求取消)

升级已有 Next WebSocket rewrite 时，在 `httpNext()` 中显式声明它接管的请求。例如，Next 配置中已有将 `/socket` 转发到 WebSocket 服务的 rewrite 时，可使用以下接线。回调在 Next 原生 Upgrade 回调就绪、业务处理器与 HMR 均未接管时执行。返回 `true` 后连接交给 Next，由对应 rewrite 处理。

```js
const prepare = httpNext({
  dir: './web',
  routing: 'koa-first',
  shouldForwardUpgrade: request => request.url?.split('?', 1)[0] === '/socket',
})
```

## 验证

在仓库根目录运行 `pnpm test`，或 `pnpm build` 后运行 `pnpm --filter @ainess/http-next test:integration`。真实 Next 项目验证两种分流、RSC、Server Action、请求取消、业务 WebSocket 和显式 rewrite 的同端口收发与清理，也验证开发态 HMR 前缀和在新进程复用同一端口。

需要验证生产渲染时，先运行 `pnpm --filter @ainess/http-next exec next build test/fixtures/web` 构建同一夹具，再运行 `AINESS_TEST_NEXT_PRODUCTION=1 pnpm --filter @ainess/http-next test:integration`。生产用例覆盖同路径并发和停机后拒绝、失败后重试，以及新进程复用同一端口。 [前缀分流测试](test/http-next.integration.js) · [Koa 优先测试](test/koa-first.integration.js) · [重启测试](test/dev-restart.integration.js)
