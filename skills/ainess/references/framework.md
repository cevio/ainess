# @ainess/framework

在应用的 ESM 配置中默认导出 `defineApp({ plugins, entries })`，各项用 `use(plugin, options)` 包装原生 Cordis 插件。提供者、Model 和路由注册放在 `plugins`，监听器放在 `entries`。同组依赖通过 `inject` 声明。用 `app.start({ signal })` 等待就绪，可通过 `signal` 取消等待。省略 `startupTimeoutMs` 时持续等待就绪。启动取消或失败会清理已挂载的资源，关闭已启动实例用 `await running.stop()`。 [framework 手册](https://github.com/cevio/ainess/blob/main/packages/framework/README.md)

配置也可通过 `defineApp(() => ({ plugins, entries }))` 或 `defineApp(async ({ signal }) => ...)` 生成。工厂在每次启动时执行，接收可选信号，可将它传给配置 I/O。配置校验通过后开始装配，`startupTimeoutMs` 从此时计时。 [配置工厂示例](https://github.com/cevio/ainess/blob/main/packages/framework/README.md#配置工厂)

## 声明应用

宿主提供 `@ainess/framework`、`@deepseek-ai/cordis` 和示例使用的 `@ainess/http`。将以下内容保存为 `ainess.config.mjs`。框架等 HTTP 服务和路由就绪后再启动监听器。

```js
import { defineApp, use } from '@ainess/framework'
import { defineController, http, httpListener } from '@ainess/http'

export default defineApp({
  plugins: {
    http: use(http),
    health: use({
      inject: ['http'],
      apply(ctx) {
        ctx.http.route('GET', '/health', defineController(() => ({ ok: true })))
      },
    }),
  },
  entries: {
    web: use(httpListener, { host: '127.0.0.1', port: 3000 }),
  },
})
```

程序入口可将以下内容保存为 `check.mjs`。运行 `node check.mjs` 应输出 `{ ok: true }`。也可使用 `ainess-start` 运行同一份配置。 [启动命令](app-start.md)

```js
import app from './ainess.config.mjs'

const running = await app.start()
try {
  const address = running.ctx.http.address()
  if (!address) throw new Error('HTTP listener did not start')
  const response = await fetch(`http://127.0.0.1:${address.port}/health`, {
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  console.log(await response.json())
} finally {
  await running.stop()
}
```

每次启动创建独立根 Context。安装项可以设为 `false` 以跳过，配置键用于诊断启动错误。自定义安装项的 `mount` 在准备计划时读取，调用时以该安装项作为接收者。需要按启动选择安装项时使用配置工厂。`startupTimeoutMs` 按单调时钟覆盖两个阶段，继续装配或报告就绪前检查期限，超时后等待资源回收。停止时先排空入口，再释放根 Context 的提供者。同一实例的 `stop()` 调用共享一个清理 Promise，包括从卸载通知发起的调用。 [HTTP 监听器与 Controller 装配](http.md)

按目录加载时，在 `plugins` 中给 `http` 和 `micro` 传入各自的 `controllers` 选项。Registry 和要登记的服务 ID 由 `micro` 配置，`entries` 中的 `microListener` 负责绑定和登记。 [Micro 装配](micro.md#启动业务监听器)

WebSocket 在 `plugins` 中通过 `use(websocket, { routes })` 装配目录，独立端口在 `entries` 中通过 `use(websocketListener, { host, port })` 启动。 [WebSocket 目录装配](websocket.md#按文件装配命名端点)

Controller RSC 页面先用 `@ainess/rsc-site-build` 的 `buildWeb()` 生成发布目录，再在 `plugins` 中通过 `use(rscClient({ directory }))` 装配。页面复用 `entries` 中的 `httpListener`，可与 `httpNext()` 共用同一端口。 [网站构建](rsc-site-build.md) · [网站装配](rsc-client.md)
