# @ainess/framework

在应用的 ESM 配置中默认导出 `defineApp({ plugins, entries })`，各项用 `use(plugin, options)` 包装原生 Cordis 插件。提供者、Model 和路由注册放在 `plugins`，监听器放在 `entries`。同组依赖通过 `inject` 声明。用 `app.start({ signal })` 等待就绪，可通过 `signal` 取消等待。省略 `startupTimeoutMs` 时持续等待就绪。启动取消或失败会清理已挂载的资源，关闭已启动实例用 `await running.stop()`。 [framework 手册](https://github.com/cevio/ainess/blob/main/packages/framework/README.md)

应用内服务放在默认的 `src/services/`，以 `*.service.{ts,mts,js,mjs}` 默认导出 `defineService(name, { inject?, setup })`。`services` 可指定工作目录相对路径、文件 URL 或 `false`。编译后用配置模块相对 URL 指向同次发布目录。服务与 `plugins` 同组挂载。`setup(ctx, { signal })` 返回通过 `ctx[name]` 访问的 API，可用 `InferService` 提取类型。服务通过 `ctx.effect()` 管理资源。配置来自 Config Center 时，可用客户端的 `subscribeConfig()` 适配 `setup`。 [服务装配与调用](https://github.com/cevio/ainess/blob/main/packages/framework/README.md#按目录装配服务) · [配置订阅示例](config-center-client.md)

配置也可通过 `defineApp(() => ({ plugins, entries }))` 或 `defineApp(async ({ signal }) => ...)` 生成。工厂在每次启动时执行，接收可选信号，可将它传给配置 I/O。配置校验通过后开始装配，`startupTimeoutMs` 从此时计时。 [配置工厂示例](https://github.com/cevio/ainess/blob/main/packages/framework/README.md#配置工厂)

`plugins` 和 `entries` 都接受只读数组，每项可设为 `false` 跳过。前置插件和目录服务由 Cordis 同组装配。整组就绪后，入口按下标逐项挂载，上一项就绪后才继续。将入口依赖的提供者排在前面。入口失败、超时或取消会停止后续挂载并清理已挂载入口。本次启动共用一个期限和取消信号。

## 声明应用

宿主提供 `@ainess/framework`、`@deepseek-ai/cordis` 和示例使用的 `@ainess/http`。将以下内容保存为 `ainess.config.mjs`。框架等 HTTP 服务和路由就绪后再启动监听器。

```js
import { defineApp, use } from '@ainess/framework'
import { defineController, http, httpListener } from '@ainess/http'

export default defineApp({
  plugins: [
    use(http),
    use({
      name: 'health',
      inject: ['http'],
      apply(ctx) {
        ctx.http.route('GET', '/health', defineController(() => ({ ok: true })))
      },
    }),
  ],
  entries: [
    use(httpListener, { host: '127.0.0.1', port: 3000 }),
  ],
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

每次启动创建独立根 Context。`use()` 用 `plugin.name` 和原数组下标生成启动诊断，例如 `http-listener (entries[0])`。匿名项只显示位置。挂载和启动错误保留 `cause`，超时列出可识别的缺失依赖。自定义安装项的 `mount` 在准备计划时读取，调用时以该安装项作为接收者。停止时先排空入口，再释放根 Context 的提供者。同一实例的 `stop()` 调用共享一个清理 Promise，包括从卸载通知发起的调用。 [HTTP 监听器与 Controller 装配](http.md)

按目录加载时，在 `plugins` 中给 `http` 和 `micro` 传入各自的 `controllers` 选项。Registry 和要登记的服务 ID 由 `micro` 配置，`entries` 中的 `microListener` 负责绑定和登记。 [Micro 装配](micro.md#启动业务监听器)

WebSocket 在 `plugins` 中通过 `use(websocket, { routes })` 装配目录，独立端口在 `entries` 中通过 `use(websocketListener, { host, port })` 启动。 [WebSocket 目录装配](websocket.md#按文件装配命名端点)

Controller RSC 页面先用 `@ainess/rsc-site-build` 的 `buildWeb()` 生成发布目录，再在 `plugins` 中通过 `use(rscClient({ directory }))` 装配。页面复用 `entries` 中的 `httpListener`，可与 `httpNext()` 共用同一端口。 [网站构建](rsc-site-build.md) · [网站装配](rsc-client.md)
