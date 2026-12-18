# @ainess/http

提供 Cordis 的 `http` 服务和 HTTP 监听入口。业务插件使用 Koa 中间件和路由，宿主决定何时监听。单个或动态路由可用 `ctx.http.route()`，按文件维护的 Controller 可一次装配整个目录。宿主提供工作区所用的 `@deepseek-ai/cordis`，本包提供 Koa、find-my-way 和目录加载依赖。

## 快速开始

保存为 `health.mjs` 后运行 `node health.mjs`。程序注册路由后使用空闲端口监听，发出真实请求，再排空监听器和根 Fiber。

```js
import assert from 'node:assert/strict'
import { defineController, http, httpListener } from '@ainess/http'
import { Context } from '@deepseek-ai/cordis'

const app = new Context()
try {
  await app.plugin(http).await()
  await app.plugin({
    inject: ['http'],
    apply(ctx) {
      ctx.http.route('GET', '/health', defineController(() => ({ ok: true })))
    },
  }).await()

  const listener = app.plugin(httpListener, { host: '127.0.0.1', port: 0 })
  try {
    await listener.await()
    const address = app.http.address()
    assert.ok(address)
    const response = await fetch(`http://127.0.0.1:${address.port}/health`, {
      signal: AbortSignal.timeout(5_000),
    })
    assert.equal(response.status, 200)
    console.log(await response.json())
  } finally {
    await listener.dispose()
  }
} finally {
  await app.fiber.dispose()
}
```

框架应用可把 `http` 和路由插件放在 `plugins`，把 `httpListener` 放在 `entries`。独立使用 Cordis 时，宿主负责等待路由装配和监听完成。 [固定参数与配置中心示例](#应用装配)

## 路由和 Controller

| 公开入口 | 使用场景 |
| --- | --- |
| `@ainess/http` | 安装 `http` 和 `httpListener`，用 `defineController()` 编写路由中间件。 |
| `@ainess/http/controllers` | 在 Cordis 中独立装配目录，或在构建时把文件名投影为路由。 [Controller 目录](#按目录装配-controller) |
| `@ainess/http/request-signal` | 在 Node 请求处理或原生适配器中取得取消信号、关联 Node 响应流。 [请求取消](#请求取消) |
| `@ainess/http/config-center` | 从配置中心装配服务和监听器。 [应用装配](#应用装配) |

从 `@ainess/http` 导入以下接口和类型。省略 `HttpOptions` 时应用 Koa 和 find-my-way 的默认选项，应用可按需装配 Controller。 [Koa 应用选项](https://koajs.com/#settings) · [find-my-way 路由器选项](https://github.com/delvedor/find-my-way#usage)

| 接口或类型 | 契约 |
| --- | --- |
| `http` 和 `HttpOptions` | `ctx.plugin(http, options?)` 安装服务。`koa` 可传 Koa 构造选项。`router` 可设置 `caseSensitive`、`ignoreTrailingSlash`、`ignoreDuplicateSlashes` 和 `maxParamLength`，省略时沿用底层默认值。`controllers` 可配置下文的 `HttpControllerDirectoryOptions`。 |
| `HttpService` | 消费插件声明 `inject: ['http']` 后，通过 `ctx.http` 使用 `use()`、`route()`、`routeLiteral()`、`address()` 和 `registerUpgrade()`。 |
| `HttpMethod` 和 `HttpRouteMiddleware` | 使用 find-my-way 的 HTTP 方法类型和带 `params: Record<string, string \| undefined>` 的 Koa 路由中间件类型。 |
| `ctx.http.use(middleware)` | 注册全局 Koa 中间件，返回 `void`。用 `await next()` 进入后续中间件和路由。随调用方 Fiber 清理。 |
| `ctx.http.route(method, path, ...middlewares)` | 路径以 `/` 开头，使用单个方法和至少一个中间件，返回可调用的撤销函数。路由随调用方 Fiber 清理，也可主动调用该函数撤销。重复注册同一方法和路由模式会抛错。 |
| `ctx.http.routeLiteral(method, path, ...middlewares)` | 注册静态字面路径，沿用 `route()` 的参数和撤销函数。用于路径中的冒号或 URI 编码应作为字面字符的场景。 |
| `ctx.http.address()` | 返回实际监听地址 `AddressInfo`，尚未监听或监听关闭时返回 `null`。 |
| `ctx.http.registerUpgrade(handle)` | 注册原生协议升级处理器，返回撤销函数。回调控制是否接管升级请求。 [协议升级](#协议升级) |

显式路由支持 `:param` 和末尾 `*`，分别从 `request.params.param` 和 `request.params['*']` 读取。注册路径使用路径部分，`?` 和 `#` 会被拒绝。`HEAD` 优先匹配显式路由，然后查找同路径的 `GET`。路由冲突在注册时报告。为全站共享的能力使用 `use()`，为只处理某些请求的校验、鉴权或请求体解析使用对应路由的中间件。 [Koa 中间件](https://koajs.com/#cascading)

中间件在注册时校验。每个请求使用进入中间件链时选定的函数，撤销共享中间件只影响后续请求。中间件可等待 `next()` 完成后执行后续逻辑，重复调用 `next()` 会被拒绝。

`defineController()` 返回 `HttpRouteMiddleware`，创建时读取并校验处理函数和可选的 Standard Schema 验证函数，后续请求调用同一组函数并保留各自的 `this`。处理函数可以同步或异步。支持以下形态。

| 形态 | `handle(request, input)` 的 `input` |
| --- | --- |
| `defineController(handle)` 或 `defineController({ handle })` | `HttpControllerInput`，即 `{ params, query, body }`。 |
| `defineController({ schema, handle })` | `HttpControllerOptions<Input>` 接受 Standard Schema。校验一次并将解析后的 `Input` 传入，失败时抛出带 `issues` 的 `400 Invalid request`。 |

第一个参数始终是原始 Koa Context。`body` 来自前置中间件写入的 `request.request.body`，没有解析时为 `undefined`。处理函数返回的非 `undefined` 值成为响应体，返回 `undefined` 时保留它设置的 Koa 响应。可用共享错误中间件处理校验异常。已有 Schema 时直接传入，避免重复解析同一份请求输入。 [Standard Schema](https://standardschema.dev/)

对于静态资源等字面 URL，使用 `ctx.http.routeLiteral(method, path, ...middleware)`。传入以 `/` 开头的未编码路径，路由器识别字面冒号和等效的逐段 URI 编码，保持原始请求路径与查询。匹配优先级、大小写与斜杠选项、GET 与 HEAD 回退、返回的清理函数和 Fiber 归属沿用显式路由。路径不能包含 `*`、`?`、`#`、反斜杠或控制字符。编码后的路径分隔符及分号沿用 HTTP 的原有处理。

## 按目录装配 Controller

创建 `controllers/users/[id].controller.mjs`，默认导出同步工厂。工厂接收装配插件的 Cordis Context，返回一个 `HttpControllerDefinition` 或非空数组。每个定义提供一个 `method` 和非空 `middlewares` 列表。同一路径的多个方法可以由一个工厂声明。

```js
import { defineController } from '@ainess/http'

/** @type {import('@ainess/http/controllers').HttpControllerModule} */
const controller = () => ({
  method: 'GET',
  middlewares: [defineController((_request, { params }) => ({ id: params.id }))],
})

export default controller
```

在快速开始中，用以下代码安装 `http` 并加载目录。监听启动后，发起 `GET /api/users/42` 即可取得 `{"id":"42"}`。

```js
import { http } from '@ainess/http'

await app.plugin(http, {
  controllers: {
    directory: new URL('./controllers/', import.meta.url),
    prefix: '/api',
  },
}).await()
```

使用 Framework 时，将同一配置传给 `plugins` 中的 `use(http, options)`。`controllers.inject` 声明工厂所需的其他服务。HTTP 服务等依赖就绪和路由注册完成后才可注入，装配错误通过 `Fiber.await()` 传播。目录工厂可以使用本次装配的 `ctx.http`。启动期间调用 `Fiber.update()` 触发重启时，旧目录结束等待并按新配置启动。

| `@ainess/http/controllers` 接口 | 用法 |
| --- | --- |
| `httpControllers(options: HttpControllerDirectoryOptions)` | 返回 Cordis 插件，自动注入 `http`。`options.inject` 默认 `[]`，创建插件时检查数组的每个位置是否为非空服务名，遇到空槽时抛出 `TypeError`。 |
| `loadHttpControllers(ctx, options: HttpControllersOptions): Promise<void>` | 在已有插件的 `apply()` 中等待目录注册完成。该插件同时声明 `http` 和工厂所需服务。 |
| `resolveHttpFileRoute(stem, { prefix?, source? }?)` | 按文件路由语法返回 `{ path, catchAllName }`，无通配段时 `catchAllName` 为 `undefined`。传入不含文件后缀的相对文件 stem，`source` 可补充诊断来源。路径无效时抛错。 |
| `HttpControllerModule`、`HttpControllerDefinition` | 为模块默认工厂和单条方法定义提供类型。`HttpControllersOptions` 包含 `directory`、`prefix?` 和 `extensions?`，`HttpControllerDirectoryOptions` 还接受 `inject?`。 |

`http.controllers`、独立目录插件和 `loadHttpControllers()` 共用必填的 `directory`（路径或 `file:` URL）、`extensions`（默认 `['.js', '.mjs']`）和 `prefix`（默认空）。相对目录以工作目录为准。Loader 递归扫描目录中的普通文件，按相对路径顺序装配，默认匹配 `*.controller.js` 和 `*.controller.mjs`。两种扩展名使用上述相同的 ESM 默认导出写法。TypeScript 应用通常扫描编译目录，宿主可直接导入 TypeScript 时可显式配置 `extensions: ['.ts']`。

同一 Node.js 运行环境中，Controller 目录插件和监听插件可从不同的同版本安装加载，仍使用当前 Context 的 HTTP 服务。路由撤销随装配插件执行。

| 以 `/api` 为前缀的文件 | URL 与参数 |
| --- | --- |
| `index.controller.js` | `/api` |
| `users/(staff)/[id].controller.js` | `/api/users/:id`，`request.params.id` 是路径参数。 |
| `files/[...parts].controller.js` | `/api/files/*`，`request.params.parts` 是非空剩余路径字符串。 |

如果更具体的文件通配路由没有剩余路径，继续按同一 HTTP 方法寻找匹配。例如同时声明 `files/[...parts]` 和 `files/images/[...images]` 时，`/api/files/images/` 由前者处理。相同方法和路由模式的显式通配与文件通配会报告注册冲突。

装配先检查整批文件路径，再导入、调用同步工厂并注册。失败时报告来源文件，注册冲突回滚本批路由。路由归调用方 Fiber 所有。装配期间若作用域卸载、配置更新触发重启或必需服务被撤销，结束对旧模块导入的等待，跳过后续导入、工厂及本批注册。已开始的模块顶层代码仍会完成。工厂负责同步组装路由，连接和资源初始化交给已有的业务插件。 [文件路由语法](../loader/README.md#文件路由)

## 监听与适配器

每个 `http` 服务可挂载一个 `httpListener`。`Fiber.await()` 等待绑定和适配器均就绪，启动失败会关闭监听器并清理已准备好的适配器。监听通过 `HttpListenerOptions` 配置。

| 字段 | 契约 |
| --- | --- |
| `port` | 必填，传入 `0` 由系统分配空闲端口。 |
| `host` | 可选，将监听地址传给 Node。省略时由 Node 选择默认绑定地址。 |
| `shutdownTimeoutMs` | 默认 `30_000` 毫秒，接受 `0` 到 `2_147_483_647` 的整数。到期关闭剩余连接。 |
| `prepare` | 可选 `HttpPrepare`，收到 Node `Server`、原生 `handleHttp`、启动用 `AbortSignal` 和可选的 `bind()`，可同步或异步返回 `PreparedHttp`。直接调用适配器时信号和 `bind()` 可省略。 |

默认在 `prepare()` 完成后绑定端口。需要在准备阶段读取实际 TCP 地址的适配器可调用并等待 `bind()`，尤其适用于端口 `0`。重复调用共享同一次绑定。提前绑定期间 HTTP 请求和 Upgrade 返回 `503`，业务处理器在适配器成功准备后启用。包装适配器时用 `(...args) => prepare(...args)` 转发启动信号和绑定能力。

`HttpHandler` 接收 Node 的 `IncomingMessage` 和 `ServerResponse`，返回 `void` 或 `Promise<void>`。`PreparedHttp` 必须提供 `handle`，可选 `onRouteMiss`、`onUpgrade` 和 `dispose`。启动时只读取和绑定一次，已提供的成员必须是函数，可选成员可以省略或设为 `undefined`。调用这些方法时，`this` 指向 `prepare` 返回的对象。成员校验失败时，`Fiber.await()` 抛出标明成员的 `TypeError`，已绑定的端口和有效的 `dispose` 仍按关闭顺序清理。

`handleHttp` 是 Ainess 的原生请求处理函数。使用 `onRouteMiss` 时由 `handleHttp` 进入 Koa，路由未匹配且 Koa 链执行完后，只有响应未被接管、请求流仍可用的请求才交给回退。已读完的空请求也由 Koa 响应。需要托管 Next.js 时直接使用 `httpNext()`。 [Next.js 适配器](../http-next/README.md)

关闭时监听器停止接收新连接，通知协议处理方并排空在途响应，关闭剩余连接后执行 `dispose`。进入排空后到达监听回调的请求返回 `503`。监听器负责关闭连接，应用负责先等监听器清理，再释放路由和底层服务。程序使用 `listener.dispose()`，由 framework 装配的应用使用 `running.stop()`。

适配器可用启动信号取消初始化。启动取消时，监听器立即结束准备等待。若适配器随后返回，监听器会调用该结果的 `dispose()`。适配器的初始化失败路径负责清理自身尚未交出的资源。由启动信号自身中止的工作会正常结束。取消后出现的独立适配器错误通过 Cordis 日志报告。

与取消同时发生的独立端口绑定、适配器或清理错误仍会报告。当前启动仍有效时由 `Fiber.await()` 传播，已退役的启动通过 Cordis 日志报告。

### 协议升级

`ctx.http.registerUpgrade(handle: HttpUpgradeHandler)` 注册协议处理器并返回撤销函数，注册归调用方 Fiber。`HttpUpgradeHandler` 接收 `HttpUpgrade`，含原生 `request`、`socket`、`head` 和 `signal`。处理器同步返回 `true` 认领连接，随后可异步完成协议握手。返回 `false` 时保留 socket 和数据给下一处理方。抛错或返回 Promise 等非布尔值时，监听器记录错误并销毁 socket。

分发按该次 Upgrade 到达时的注册顺序执行。分发中新注册的处理器从下一次 Upgrade 生效，已撤销的处理器会跳过。最后调用可选的 `PreparedHttp.onUpgrade`，其签名与注册处理器相同。启用分发时，未认领的 Upgrade 返回 `404`。适配器通过这些公开入口加入同一个 `httpListener` 的 Upgrade 分发器。受管分发独占 Node Server 的 `'upgrade'` 事件。原生监听器和受管分发的注册发生冲突时，后加入的一方会收到错误。

`signal` 在监听器开始排空时中止。注册处理器接管的连接可在 `shutdownTimeoutMs` 内完成关闭握手。`PreparedHttp.onUpgrade` 接管的连接随普通 HTTP 响应排空后关闭。需要提供业务 WebSocket 时使用 `websocketHttp`。 [WebSocket 挂载示例](../websocket/README.md#挂载到-http)

只使用一个端口时，在 Framework 的 `plugins` 同组挂载 HTTP、WebSocket 和 `websocketHttp`，`entries` 只启动 HTTP 监听器。配置中心版由 `httpListenerFromConfig()` 读取共享地址，并在该地址变更时同时切换两个协议的入口。 [可复制的固定参数与配置中心项目](../../skills/ainess/samples/http-websocket/README.md)

## 应用装配

以下两份 `ainess.config.mjs` 使用同一个 [Controller 目录](#按目录装配-controller)，并将服务和监听器分别放在 `plugins` 与 `entries`。

### 使用固定参数

从 `@ainess/http` 导入 `http` 和 `httpListener`，将选项直接交给 `use()`。应用只需装配 HTTP 服务和监听器。

```js
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'

export default defineApp({
  plugins: [
    use(http, {
      router: { ignoreTrailingSlash: true, maxParamLength: 256 },
      controllers: { directory: new URL('./controllers/', import.meta.url), prefix: '/api' },
    }),
  ],
  entries: [
    use(httpListener, { host: '127.0.0.1', port: 8080, shutdownTimeoutMs: 10_000 }),
  ],
})
```

### 从配置中心装配

应用安装可选 peer `@ainess/config-center-client` 并挂载 `configCenter()`。从 `@ainess/http/config-center` 导入 `httpFromConfig(location)` 和 `httpListenerFromConfig(location)`，分别读取服务与监听器选项。两者各自接收 `{ namespace, paths }`，返回可通过 `use(plugin, overrides?)` 或 `ctx.plugin(plugin, overrides?)` 安装的插件。

配置中心监听 `127.0.0.1:9910`，在它的配置目录中创建 `http.config.yaml`。 [配置中心启动](../config-center-server/README.md#启动)

```yaml
plugin:
  router: { ignoreTrailingSlash: true, maxParamLength: 128 }
listener:
  host: '127.0.0.1'
  port: 8080
```

```js
import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { httpFromConfig, httpListenerFromConfig } from '@ainess/http/config-center'

export default defineApp({
  plugins: [
    use(configCenter({ address: { host: '127.0.0.1', port: 9910 } })),
    use(httpFromConfig({ namespace: 'http', paths: [['plugin']] }), {
      router: { maxParamLength: 256 },
      controllers: { directory: new URL('./controllers/', import.meta.url), prefix: '/api' },
    }),
  ],
  entries: [
    use(httpListenerFromConfig({ namespace: 'http', paths: [['listener']] }), {
      shutdownTimeoutMs: 10_000,
    }),
  ],
})
```

两份配置均可用 `ainess-start` 启动。请求 `http://127.0.0.1:8080/api/users/42` 应得到 `{"id":"42"}`。程序化启动时用 `await app.start()` 等待就绪，并用 `await running.stop()` 清理。 [启动和停止](../framework/README.md#就绪失败与停止)

单条路径选取 YAML 对象，多条路径按末段命名各自的顶层字段。本地值覆盖或补充 YAML，普通对象逐字段合并，数组整体替换，`undefined` 沿用 YAML。示例的 `router.maxParamLength` 使用代码里的 `256`，`router.ignoreTrailingSlash` 沿用 YAML。`HttpOverrides` 允许局部覆盖 `HttpOptions`，包含 `controllers` 内的字段。监听器接受 `HttpListenerOverrides`，本地可传 `prepare` 回调。可以只接入其中一个配置插件，例如用 `httpFromConfig()` 配合固定参数的 `httpListener`，或用固定参数的 `http` 配合 `httpListenerFromConfig()`。

启动等待首份生效配置。路由、Controller 和 Koa 选项变化时，先准备候选路由，再在现有 TCP 入口切换。已选定路由处理函数的请求可以在旧路由排空期限内完成。外部路由卸载时，各版本中尚未匹配的请求都停止使用该路由。外部中间件和 Upgrade 入口随所属 Fiber 存续，Upgrade 处理器继续按登记顺序分发。候选失败时保留当前路由。

`httpFromConfig()` 的本地覆盖可设置 `switchTimeoutMs`，默认 `30_000` 毫秒，接受 `1` 到 `2_147_483_647`。热切换的候选准备和旧路由排空各有这段期限。候选超时会清理候选、报告错误并保留当前路由。旧路由排空到期会关闭承载未完成旧响应的连接（包括长时间 SSE），然后回收旧路由并继续处理最新配置。请求交给 Next.js 等原生回退后由所在监听器排空，可以跨路由切换继续完成。首次启动使用应用的启动期限。

地址变化时，候选监听器成功绑定、完成 `prepare` 并接入当前已登记的 Upgrade 处理器后再切换，旧入口随后排空。候选绑定、适配器准备或 Upgrade 分发装配失败时，保留旧入口并报告错误。地址相同时，现有监听器使用新的 `shutdownTimeoutMs`，也可以将 `port: 0` 固定为当前实际分配的端口。停止时取消在途切换并关闭监听器、候选资源和 Watch。

`httpListenerFromConfig()` 的本地 `replacementTimeoutMs` 限制运行期间候选监听的绑定和 `prepare`，默认 `30_000` 毫秒，接受 `1` 到 `2_147_483_647`。超时后关闭候选端口，回收迟到的适配器，并继续处理最新配置。原监听器保持可用。`shutdownTimeoutMs` 控制旧监听器排空，首次绑定使用应用启动期限。

路由适配器使用配置中心的 `switchWithConfig()` 在隔离作用域准备原生 HTTP 路由。监听适配器使用 `applyWithConfig()` 管理地址绑定和排空。`HttpPrepare` 仍可按原有契约提供 Next.js 或其他原生回退。 [配置变更接口](../config-center-client/README.md) · [Next.js 适配器](../http-next/README.md)

启动期间撤销配置中心服务时，路由适配器取消当前启动。配置中心恢复后，仍挂载的路由适配器会重新等待配置并启动。

## 请求取消

从 `@ainess/http/request-signal` 导入 `getHttpRequestSignal(): AbortSignal | undefined`。它在同一 Node 运行环境的请求上下文中返回当前请求的信号，客户端提前断开时中止，正常响应结束时清理事件监听。上下文之外返回 `undefined`。在 Controller、Koa 中间件和 Node 运行时的 Next.js 服务端代码中，把信号传给支持取消的操作，例如 `fetch(url, { signal: getHttpRequestSignal() })`。

HTTP/1.1 流水线请求可以并发处理，响应按请求顺序发出。连接提前关闭时，所有未完成请求的信号都会中止，包括等待前一个响应结束的请求。已经正常结束的请求不受影响。

原生适配器和 Koa 响应处理都会略过当前请求信号本身造成的错误。通过 Koa 发送 Node `Readable` 时，HTTP 会略过客户端断连产生的 `ECONNRESET`、写入已断开连接时的 `EPIPE` 和管道的 `ERR_STREAM_PREMATURE_CLOSE`。应用可以在请求信号中止时主动销毁流。客户端提前断开时，已设置但还没发送的流和 Controller 随后返回的流也会被销毁，HTTP 仍会观察清理结果。

上游流先关闭、清理失败或应用主动上报的独立错误仍交给 Koa，即使错误码相同。管道不会重复上报 Koa 已处理的同一次响应失败。

应用若用独立信号控制 Node 响应流，可以从同一子路径导入 `bindHttpResponseSignal(body: Readable, signal: AbortSignal): void`。例如用 `Readable.from(chunks, { signal })` 创建响应流，随即调用 `bindHttpResponseSignal(body, signal)`，再设置 `request.body = body`。流本身负责响应信号。绑定后，HTTP 会保留发送前发生的清理错误，即使流上保存的原因仍是取消。重复绑定同一条流不会增加监听器。临时监听在 HTTP 接管或流结束时移除。流已关闭但仍有待派发的错误时，HTTP 会等这次错误处理完再移除监听。

发送绑定的流时，HTTP 根据实际流错误及其原因识别取消，并将独立异常交给 Koa。响应状态、头部和 HEAD 行为沿用 Koa。客户端仍能观察到未发送完的响应中断。

## 验证

在仓库根目录运行 `pnpm test`，或 `pnpm build` 后运行 `node --test packages/http/test/*.test.js`。测试发出真实 HTTP 请求和协议升级，验证路由、一次性校验、目录冲突回滚、并发请求取消隔离、TCP 重置、响应流报错和关闭期限。 [HTTP 测试](test/http.test.js) · [Controller 测试](test/controllers.test.js) · [取消测试](test/request-signal.test.js) · [Upgrade 测试](test/upgrade.test.js)
