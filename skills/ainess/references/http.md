# @ainess/http

宿主提供 `@deepseek-ai/cordis`。安装 `http` 后，业务插件声明 `inject: ['http']`，用 `ctx.http.use()` 注册共享的 Koa 中间件，用 `ctx.http.route()` 注册显式路由。中间件和路由随注册它们的 Fiber 清理。`defineController({ schema, handle })` 在声明时捕获验证函数和处理函数，每个请求调用 `handle` 前校验一次输入，失败返回 `400`。`body` 由前置 Koa 中间件解析。 [HTTP 手册](https://github.com/cevio/ainess/blob/main/packages/http/README.md) · [显式路由示例](framework.md#声明应用)

文件式路由在 `http` 插件的 `controllers` 选项中配置 `directory`、可选的 `prefix` 和 `inject`，等工厂依赖和路由注册就绪后公开 HTTP 服务。默认加载 `*.controller.js` 和 `*.controller.mjs`，文件默认导出接收 Context 的同步工厂。需要单独挂载目录时，从 `@ainess/http/controllers` 导入 `httpControllers(options)`。在已有插件内加载时，由调用方声明所需依赖并等待 `loadHttpControllers(ctx, options)`。文件路径解析由 Loader 提供，本批注册冲突由目录插件回滚。 [文件路由](loader.md)

文件名中的 `[name]` 表示路径参数，末尾 `[...name]` 匹配非空剩余路径。更具体的通配路由没有剩余路径时，同一 HTTP 方法的上级通配仍可匹配。

等路由装配后再启动 `httpListener`，用 `ctx.http.address()` 取得实际监听地址。来自 `@ainess/http/request-signal` 的 `getHttpRequestSignal()` 会在客户端提前断开时中止。在请求内将信号传给支持取消的下游。使用 Next.js 回退时，在命中的 API 路由内解析请求体。 [Next.js 分流与关闭](http-next.md)

原生适配器和 Koa 响应处理都会略过当前请求信号本身造成的错误，独立失败沿该入口报告。

如果使用应用信号来控制 Node `Readable` 响应，创建流时传入该信号，然后用 `@ainess/http/request-signal` 的 `bindHttpResponseSignal(body, signal)` 记录同一个信号，再设置 Koa 的 `request.body`。HTTP 根据流错误及其原因识别取消，独立错误交给 Koa。部分响应中断时，客户端仍会收到传输失败。

自定义 `prepare` 需要在启动期间取得实际 TCP 地址时，可以等待第四个参数 `bind()`。初始化完成前访问提前绑定的端口会收到 `503`。包装现有适配器时转发全部准备参数。

`PreparedHttp` 必须提供函数 `handle`，其余成员可省略或设为 `undefined`。启动时验证并绑定这些方法一次，`this` 指向适配器对象。校验失败由 `Fiber.await()` 报告，监听器先排空，再调用有效的 `dispose`。已退役的启动与取消同时发生独立错误时，由 Cordis 日志报告。

协议适配器通过 `ctx.http.registerUpgrade(handle)` 或 `PreparedHttp.onUpgrade` 参加共享 Upgrade 分发。Upgrade 处理器同步返回 `true` 接管连接，返回 `false` 转交下一处理方。新增处理器从下一次 Upgrade 生效，分发会跳过已撤销的处理器。受管分发独占 Node Server 的 `'upgrade'` 事件。监听器排空时中止 `HttpUpgrade.signal`，接管方可在总关闭期限内发送协议关闭帧。业务 WebSocket 应用使用 `websocketHttp`。 [同端口 WebSocket](websocket.md#运行两种入口)

静态资源等字面 URL 使用 `ctx.http.routeLiteral(method, path, ...middleware)`，传入未编码的绝对 URL 路径。原始路径和等效编码沿用相同的路由器大小写与斜杠选项。构建 Controller 清单时，从 `@ainess/http/controllers` 复用 `resolveHttpFileRoute(stem, options?)`。在目录装配期间更新配置并触发 Fiber 重启时，停止等待旧模块，跳过旧批次尚未开始的步骤。

同一 Node.js 运行环境中的同版本安装可以组合 HTTP 服务、Controller 目录插件和监听器，按装配插件的 Fiber 注册和撤销路由。

需要配置中心时，先装配 `configCenter()`，从 `@ainess/http/config-center` 使用 `use(httpFromConfig(location), overrides?)` 和 `use(httpListenerFromConfig(location), overrides?)`。`location` 指明 `namespace` 与 `paths`。本地覆盖可补充 Controller 目录、路由器参数或 `prepare` 回调。插件切换候选路由时继续使用原 TCP 入口。`httpFromConfig` 的本地 `switchTimeoutMs` 分别限制候选路由的准备和旧请求排空，原生回退的响应由当前监听器管理。`httpListenerFromConfig` 的本地 `replacementTimeoutMs` 限制运行期间候选监听的绑定与准备，失败保留原入口。两项默认 `30_000` 毫秒。两个配置插件可独立与固定参数入口组合。 [配置中心装配示例](https://github.com/cevio/ainess/blob/main/packages/http/README.md#从配置中心装配) · [配置中心客户端](config-center-client.md)

## 运行 HTTP 与 WebSocket

复制 [HTTP 和 WebSocket 共用端口示例](../samples/http-websocket/README.md)。两份应用配置复用 Controller 和 WebSocket 路由文件。固定参数用 `httpListener`。配置中心用 `httpListenerFromConfig()` 读取共享地址并处理变更。本地选项提供各 Loader 的目录 URL，并覆盖 YAML 的关闭期限。运行示例中的 smoke 检查真实 HTTP 和 WebSocket 请求。

## 运行 HTTP、Model 和 TypeORM

复制 [HTTP、Model 和 TypeORM 示例](../samples/http-model-typeorm/README.md) 可用内存 SQLite 验证依赖注入、请求校验和清理。`http.controllers.inject` 声明 Controller 所需的 Model 方法，入口校验方法的 Schema 后传入解析结果和请求取消信号。`pnpm verify` 实际请求有效 ID、无效 ID 和不存在的记录，并等待监听器与数据源关闭。

项目已有 Cordis 宿主时，将提供者和消费插件挂到现有 Context。等路由及依赖就绪再挂载监听器，先等待监听 Fiber 的 `dispose()`，再等待根 Fiber 的 `dispose()`。 [CLI 启停](cli.md) · [Model 声明与类型生成](model.md) · [TypeORM 事务](typeorm.md)
