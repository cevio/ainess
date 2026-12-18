# @ainess/websocket

给 Cordis 应用提供 WebSocket 服务。业务通过 `ctx.websocket.route()` 注册端点，应用选择独立监听或挂载到 `@ainess/http`。两个入口可以同时提供本地端点和[透明反向代理](#透明反向代理)。

浏览器和 Node.js 应用可用独立的 `@ainess/websocket-client` 建连和自动重连。 [客户端使用手册](../websocket-client/README.md)

用 Framework 装配独立入口时，可在应用中直接传入固定参数，也可从配置中心读取服务和监听器选项。 [两种应用配置](#应用装配)

## 独立启动

应用安装 `@ainess/websocket` 和工作区兼容的 `@deepseek-ai/cordis`。包使用 `ws` 实现 WebSocket 协议。独立入口直接绑定端口，用 Node 原生 HTTP Server 完成建连时的 Upgrade 握手。客户端收到 `101` 后通过 WebSocket 帧收发消息。普通 HTTP 请求返回 `404`。 [WebSocket 协议](https://www.rfc-editor.org/rfc/rfc6455#section-1.3)

将以下代码保存为 `echo.mjs` 后运行 `node echo.mjs`。它使用空闲端口监听，发出一次真实消息并等待连接和监听器清理。

```js
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { websocket, websocketListener } from '@ainess/websocket'

const app = new Context()
try {
  await app.plugin(websocket).await()
  await app.plugin({
    inject: ['websocket'],
    apply(ctx) {
      ctx.websocket.route('/ws/echo', {
        onMessage: (connection, message) => connection.send(message),
      })
    },
  }).await()

  const listener = app.plugin(websocketListener, { host: '127.0.0.1', port: 0 })
  try {
    await listener.await()
    const address = app.websocket.address()
    assert.ok(address)
    const client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/echo`)
    const signal = AbortSignal.timeout(5_000)
    await once(client, 'open', { signal })
    const reply = once(client, 'message', { signal })
    client.send('hello')
    assert.equal((await reply)[0].data, 'hello')
    const closed = once(client, 'close', { signal })
    await listener.dispose()
    assert.equal((await closed)[0].code, 1001)
  } finally {
    await listener.dispose()
  }
} finally {
  await app.fiber.dispose()
}
```

## 挂载到 HTTP

应用另外安装 `@ainess/http`。先安装 `http`、`websocket`、业务路由和 `websocketHttp`，再挂载 `httpListener`。使用 Framework 时，将服务、路由和 Upgrade 适配器放在 `plugins`，将共享监听器放在 `entries`。路由既可显式注册，也可通过 `websocket` 的 `routes` 加载。在上述例子中改用以下装配，客户端用 `app.http.address()` 查询共享端口。 [共享端口示例项目](../../skills/ainess/samples/http-websocket/README.md) · [HTTP 监听器](../http/README.md#监听与适配器)

```js
import { http, httpListener } from '@ainess/http'
import { websocketHttp } from '@ainess/websocket/http'

await app.plugin(http).await()
await app.plugin(websocketHttp).await()
const listener = app.plugin(httpListener, { host: '127.0.0.1', port: 0 })
```

共享监听器优先将命中的 WebSocket 握手交给业务路由。使用 `httpNext()` 时，开发态 HMR 和应用显式交给 Next rewrite 的 Upgrade 由 Next.js 处理。其余无人接管的 Upgrade 由 HTTP 返回 `404`。普通 HTTP 请求仍按其 HTTP 路由处理，可以和 WebSocket 使用相同路径。共用端口只需一个 HTTP 监听器。配置中心版可用 `websocketFromConfig()` 读取服务参数，用 `httpListenerFromConfig()` 管理共享地址。`websocketListenerFromConfig()` 用于额外的独立 WebSocket 端口。 [Next.js 装配](../http-next/README.md)

## 应用装配

在应用的 `ws` 目录创建 `echo.ws.mjs`。以下两种配置都使用这个回显端点。

```js
/** @type {import('@ainess/websocket/loader').WebSocketRouteModule} */
const echo = () => ({
  onMessage: (connection, message) => connection.send(message),
})
export default echo
```

### 使用固定参数

从 `@ainess/websocket` 导入 `websocket` 和 `websocketListener`，将选项直接交给 `use()`。

```js
import { defineApp, use } from '@ainess/framework'
import { websocket, websocketListener } from '@ainess/websocket'

export default defineApp({
  plugins: [
    use(websocket, {
      heartbeatIntervalMs: 30_000,
      routes: { directory: new URL('./ws/', import.meta.url), prefix: '/ws' },
    }),
  ],
  entries: [
    use(websocketListener, { host: '127.0.0.1', port: 3002, shutdownTimeoutMs: 10_000 }),
  ],
})
```

### 从配置中心装配

应用安装可选 peer `@ainess/config-center-client` 并挂载 `configCenter()`。从 `@ainess/websocket/config-center` 导入 `websocketFromConfig({ namespace, paths })` 和 `websocketListenerFromConfig({ namespace, paths })`，分别读取服务与独立监听器选项。

配置中心监听 `127.0.0.1:9910`，在它的配置目录中创建 `websocket.config.yaml`。 [配置中心启动](../config-center-server/README.md#启动)

```yaml
plugin:
  heartbeatIntervalMs: 30000
  routes: { prefix: /ws }
listener:
  host: 127.0.0.1
  port: 3002
  shutdownTimeoutMs: 30000
```

```js
import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { websocketFromConfig, websocketListenerFromConfig } from '@ainess/websocket/config-center'

export default defineApp({
  plugins: [
    use(configCenter({ address: { host: '127.0.0.1', port: 9910 } })),
    use(websocketFromConfig({ namespace: 'websocket', paths: [['plugin']] }), {
      routes: { directory: new URL('./ws/', import.meta.url) },
    }),
  ],
  entries: [
    use(websocketListenerFromConfig({ namespace: 'websocket', paths: [['listener']] }), {
      shutdownTimeoutMs: 10_000,
    }),
  ],
})
```

任选一份配置保存为 `ainess.config.mjs`。用 `ainess-start` 启动后，可连接 `ws://127.0.0.1:3002/ws/echo` 发送消息并收到回显。程序化启动时用 `await app.start()` 等待就绪，并用 `await running.stop()` 清理。 [启动和停止](../framework/README.md#就绪失败与停止)

`use()` 或 `ctx.plugin()` 的第二个参数接收本地选项。普通对象逐字段合并，本地值优先，`undefined` 沿用 YAML，数组整体替换。一个路径选择完整对象，多个路径用各路径末段作为顶层选项名。示例从代码取得 `routes.directory` 和 `shutdownTimeoutMs: 10_000`，从 YAML 取得 `routes.prefix`、监听地址和端口。可以只接入其中一个配置插件，例如用 `websocketFromConfig()` 配合固定参数的 `websocketListener`，或用固定参数的 `websocket` 配合 `websocketListenerFromConfig()`。共用 HTTP 端口时，由 `websocketHttp` 挂载服务，HTTP 入口管理监听地址。

生效选项变化时，配置适配器先在隔离作用域装配原生 `websocket` 和目录路由，再把后续握手切到就绪的候选。手动路由和代理规则在发布前按注册顺序重放到候选，并随所属 Fiber 撤销。目录准备或路由重放失败时继续使用旧配置。独立和共享监听器继续使用原地址，旧代本地连接收到 `1001`，代理连接在传输层关闭，按原关闭期限清理。独立监听地址变更时先绑定新地址，失败时保留旧监听，成功后关闭旧入口。地址相同时，更新 `shutdownTimeoutMs` 直接修改关闭期限，也可以将 `port: 0` 固定为当前实际分配的端口。停机取消候选、释放订阅，并等待入口和连接关闭。 [配置中心客户端](../config-center-client/README.md)

`websocketFromConfig()` 的本地 `switchTimeoutMs` 限制热更新候选的目录准备和依赖等待，默认 `30_000` 毫秒，接受 `1` 到 `2_147_483_647`。超时后撤销候选，报告错误，保留活动路由和连接，并继续处理最新配置。首次装配使用应用的启动期限。

## 公开接口

| 导入入口 | 接口 | 用法 |
| --- | --- | --- |
| `@ainess/websocket` | `websocket`、`WebSocketOptions`、`WebSocketNamedEndpointLimits`、`WebSocketService` | 安装 `websocket` 服务，可通过 `routes` 装配目录，通过 `named` 配置命名端点容量。消费插件声明 `inject: ['websocket']`。 |
| `@ainess/websocket` | `WebSocketProxyOptions`、`WebSocketProxyMatch`、`WebSocketProxyRequest`、`WebSocketProxyDecision` | 用 `ctx.websocket.proxy()` 为未命中本地端点的握手选择上游或拒绝。[代理接口](#透明反向代理) |
| `@ainess/websocket` | `websocketListener`、`WebSocketListenerOptions` | 使用 `{ host?, port, shutdownTimeoutMs? }` 挂载独立入口。`port: 0` 使用空闲端口，省略 `host` 时由 Node 选择绑定地址。`shutdownTimeoutMs` 默认 `30_000` 毫秒，接受 `0` 到 `2_147_483_647`。同一服务可装配一个独立监听器。 |
| `@ainess/websocket` | `defineWebSocketEndpoint(options): WebSocketRoute`、`defineWebSocketMethod(method): WebSocketEndpointMethod` | 前者把方法、事件和中间件装成可注册的路由，后者声明单个方法并保留 Schema 类型推导。 [命名接口](#命名端点与中间件) |
| `@ainess/websocket` | `new WebSocketEndpointError(code, message?, options?)`、`WebSocketMethodMode` | 抛出错误时，可用非空 `code` 指定发送给客户端的业务码，`message` 默认等于 `code`，`options.cause` 保留本地原因。用枚举指定方法的输入和输出流向。 |
| `@ainess/websocket/http` | `websocketHttp` | 安装共享端口适配器。Fiber 自动注入 `http` 和 `websocket`，在卸载时撤销 Upgrade 注册并清理该入口的连接。 |
| `@ainess/websocket/loader` | `websocketRoutes(options: WebSocketRouteDirectoryOptions)` | 返回 Cordis 插件，给已安装的 WebSocket 服务装配目录。等待它的 `Fiber.await()` 得到启动结果。 |
| `@ainess/websocket/loader` | `loadWebSocketRoutes(ctx, options: WebSocketRoutesOptions): Promise<void>`、`WebSocketRouteModule` | 在调用方的 Fiber 上装配目录并等待注册完成。模块默认导出同步工厂。 [文件命名与导出](#按目录装配) |
| `@ainess/websocket/config-center` | `websocketFromConfig()`、`websocketListenerFromConfig()`、`WebSocketOverrides` | 从 YAML 读取服务或独立入口选项，可在安装时传入本地选项。 |

`ctx.websocket.address()` 返回独立监听器的 `AddressInfo`，未绑定或已关闭时返回 `null`。共享端口由 `ctx.http.address()` 提供。`Fiber.await()` 等待端口绑定，绑定失败向调用方传出原始错误并清理该监听器。

| 服务选项 | 默认值 | 行为 |
| --- | --- | --- |
| `maxPayload` | `1_048_576` 字节 | 原生路由单条入站消息的最大长度。超长消息关闭对应连接。 |
| `maxBufferedBytes` | `4_194_304` 字节 | 原生路由的入站队列字节数及本地发送积压上限。发送超出上限时 `send()` 拒绝。 |
| `named` | 见下文 | 命名端点的每连接容量，两个入口共用同一配置。 |
| `heartbeatIntervalMs` | `30_000` 毫秒 | 本地端点每隔此时长发送 ping。到下一轮仍未收到 pong 时结束连接，`0` 关闭心跳。 |
| `handshakeTimeoutMs` | `5_000` 毫秒 | 认领到升级的总时限。本地端点超时返回 `408`，代理返回 `504`。 |
| `closeTimeoutMs` | `5_000` 毫秒 | 主动关闭连接、卸载端点、适配器或服务的等待上限。关闭监听器使用对应入口的 `shutdownTimeoutMs`。`0` 表示尽快结束剩余连接。 |

这些选项接受上限为 `2_147_483_647` 的整数。消息大小、缓冲上限和握手时限至少为 `1`。省略时使用默认值，显式 `null` 会拒绝启动。本地端点禁用 WebSocket 消息压缩。 [ws 服务端选项](https://github.com/websockets/ws/blob/master/doc/ws.md#new-websocketserveroptions-callback)

### 端点与连接

`ctx.websocket.route(path, endpoint)` 返回可重复调用的异步撤销函数。路径以 `/` 开头，区分大小写，按原始路径做精确匹配，保留百分号编码。查询字符串不参与匹配。路径中的空白、`?` 或 `#` 抛出 `TypeError`，重复注册同一路径抛出异常。路由随调用方 Fiber 撤销。

- `WebSocketRoute<State>` 描述端点回调。可选的 `authorize` 是 `WebSocketAuthorize<State>`，接受 `WebSocketHandshake` 的 `{ request, signal }`。返回 `WebSocketAuthorization<State>` 的 `{ accept: true, state }` 允许握手并传递状态。用 `{ accept: false, status }` 返回 `400`、`401`、`403` 或 `429`。抛出或拒绝时结束握手并记录错误。省略鉴权的端点直接接受合法握手，`state` 为 `undefined`。基于 Cookie 的认证可在此处同时检查允许的 `Origin`。
- `onOpen(connection)` 先于消息回调。`onMessage(connection, message)` 在同一连接内串行处理，消息类型 `WebSocketMessage` 为 `string | Uint8Array`。等待队列最多 `256` 条消息，并受 `maxBufferedBytes` 约束。接收积压超限时关闭码为 `1013`，业务回调出错时关闭码为 `1011`。不同连接独立处理。
- `WebSocketConnection<State>` 提供 `state`、`signal`、`send(message): Promise<void>` 和 `close(code?, reason?): void`。`signal` 在连接结束或进入关闭时中止。`send()` 在本地写入回调后完成，消息送达确认由应用协议负责。`close()` 默认用 `1000` 发起关闭握手。
- `onClose(connection, info)` 在底层连接关闭后通知一次。`WebSocketCloseInfo` 提供 `code` 和 `reason`。异步通知独立完成，拒绝交给 Cordis 日志。

关闭某个入口只清理它接入的连接。关闭应用时先等待入口 Fiber 排空，再卸载根 Fiber。撤销端点时，该端点停止接收新的握手，取消在途鉴权，并向它的连接发送 `1001`。新注册可以复用同一路径。到达关闭时限时销毁剩余 socket。 [Cordis 应用生命周期](../framework/README.md#就绪失败与停止)

鉴权和原生 `onOpen`、`onMessage` 回调在取消后仍可能报告独立失败。取消信号自身造成的异常结束当前工作，独立失败交给 Cordis 日志。

## 透明反向代理

从 `4.1.0` 起，固定的 `websocket` 和 `websocketFromConfig()` 都提供 `ctx.websocket.proxy(options: WebSocketProxyOptions): Disposable<Promise<void>>`。`WebSocketService` 包含 `proxy`、`route`、`address`。`Disposable` 来自 `@deepseek-ai/cordis`。注册同步完成，缺少任一回调或传入非函数时同步抛出 `TypeError`。保存 `const remove = ctx.websocket.proxy(options)` 后可以 `await remove()` 提前撤销。调用方 Fiber 卸载也会撤销，并发撤销等待同一次清理。

先装配 `websocket`，再用 `ctx.plugin(relay(lookup))` 或 `use(relay(lookup))` 挂载以下消费插件。`lookup` 由宿主提供，按可信记录返回上游。示例里的来源和路径由应用决定。仍可同时使用[独立入口](#独立启动)和[共享入口](#挂载到-http)。[可运行的双入口示例](../../skills/ainess/samples/http-websocket/proxy.mjs)

```ts
import type { WebSocketProxyDecision } from '@ainess/websocket'
import type { Context } from '@deepseek-ai/cordis'

type Target = Extract<WebSocketProxyDecision, { target: unknown }>['target']

export function relay(lookup: (id: string, signal: AbortSignal) => Promise<Target | null>) {
  return {
    name: 'relay-example',
    inject: ['websocket'],
    apply(ctx: Context) {
      ctx.websocket.proxy({
        match: ({ pathname }) => pathname.startsWith('/relay/'),
        async resolve({ request, pathname, requestTarget, signal }) {
          if (request.headers.origin !== 'https://example.test') return { status: 403 }
          const id = /^\/relay\/([\w-]+)\//u.exec(pathname)?.[1]
          if (!id) return { status: 400 }
          const target = await lookup(id, signal)
          signal.throwIfAborted()
          if (!target) return { status: 404 }
          return {
            target,
            requestTarget: requestTarget.slice('/relay'.length),
            forwardHeaders: ['cookie'],
          }
        },
      })
    },
  }
}
```

### 选址与请求头

- `WebSocketProxyOptions.match(input: WebSocketProxyMatch): boolean` 同步检查 HTTP/1.1 WebSocket Upgrade。手动路由和 `.ws` 精确路径优先，鉴权拒绝也终止分发。其余原始路径按登记顺序匹配，首个 `true` 认领。未命中时独立入口返回 `404`，共享入口继续分发。与 Next.js 共用端口时让规则跳过 HMR 和交给 Next rewrite 的路径。
- `WebSocketProxyMatch` 提供原始 Node `request: IncomingMessage`、区分大小写且保留编码的 `pathname` 和含查询串的 `requestTarget`。仅检查请求，禁止消费请求流、修改字段或接管 socket。`resolve(input: WebSocketProxyRequest)` 在认领并通过客户端握手校验后调用一次。输入另有本次握手的 `signal: AbortSignal`，请传给可取消的查找。同步返回 `WebSocketProxyDecision` 或返回它的 Promise。
- 决策二选一。`{ status }` 用 `400` 到 `599` 的整数拒绝。`{ target, requestTarget?, forwardHeaders? }` 指定一个可信目标。`target.protocol` 取 `'ws:'` 或 `'wss:'`，`hostname` 只填主机名或 IP，`port` 为 `1` 到 `65535` 的整数。宿主负责访问控制与目标可信性，禁止直接采用客户端提供的地址。`wss:` 使用 Node TLS 证书链与主机名校验。
- 省略 `requestTarget` 时原样传递，提供时整体替换路径和查询串。使用以单个 `/` 起始的已编码路径，拒绝绝对 URL、反斜杠、片段、空白和控制字符。示例将 `/relay/a/x%2Fy?k=1&k=2&v=&q=a+b` 交给 `a`，上游收到 `/a/x%2Fy?k=1&k=2&v=&q=a+b`。
- `forwardHeaders?: readonly string[]` 默认空，按名称忽略大小写选取已有头。默认不携带 Cookie、Authorization 或自报身份。代理按目标重建 Host，重建 Connection、Upgrade，保留原始 Key、版本、Origin、子协议和扩展提议。白名单不能覆盖握手字段或恢复逐跳字段与 Connection 点名的字段。涉及必要协商字段的冲突会拒绝握手。[逐跳字段规则](https://www.rfc-editor.org/rfc/rfc9110.html#section-7.6.1)

### 升级与释放

每次命中最多新建一条上游连接，目标查找、拨号、TLS 和等待上游响应共用一次 `handshakeTimeoutMs`。校验上游 `101` 的 Upgrade、Connection、Accept、子协议与扩展协商后才向客户端写 `101`。框架校验 [WebSocket 握手](https://www.rfc-editor.org/rfc/rfc6455.html#section-4)及 [permessage-deflate 参数](https://www.rfc-editor.org/rfc/rfc7692.html#section-7.1)，压缩由两端协商。其他扩展仅接受客户端已提出的名称和参数。拒绝后不重试、不改投、不跟随重定向。

| 升级前的结果 | 客户端收到的 HTTP 状态 |
| --- | --- |
| 已认领的客户端握手非法 | `400`，不调用 `resolve` |
| 宿主拒绝或上游返回有效的 4xx / 5xx | 保留状态码。上游 `401` 可保留合法的 `WWW-Authenticate`，`429`、`503` 可保留以秒表示的 `Retry-After` |
| `match` 未同步返回布尔值、回调失败或决策非法 | `500`，向 Cordis 报告失败阶段，省略原始异常内容 |
| 连接或 TLS 失败、其他上游状态或无效升级 | `502` |
| 已认领的握手超时 | `504` |
| 规则、入口或服务停止 | 仍可写时返回 `503` |

错误响应正文为空。代理不转交上游 Set-Cookie、错误正文或自定义响应头。握手期间按 Node 流的读取高水位限制早到数据，达到上限的这一块也会保留。成功后固定目标，通过带背压的双向字节流转发[两端的预读数据](https://nodejs.org/api/http.html#event-upgrade)和后续帧。每条消息不再经过宿主回调。本地端点的容量、队列、命名方法和心跳选项只约束本地连接。应用鉴权、消息策略、心跳和主动 Close 由两端负责，主动关闭的状态码与原因随帧传递。

客户端断开、超时或撤销时中止在途查找和拨号，丢弃迟到结果。撤销规则清理它在两个入口上的连接，停止一个入口只清理该入口。规则或服务使用 `closeTimeoutMs`，监听器使用各自的 `shutdownTimeoutMs`。强制释放直接关闭传输，不保证 WebSocket 关闭码。配置切换只重放仍有效的代码注册，回调不进入 YAML。


## 命名端点与中间件

用 `defineWebSocketEndpoint(options)` 生成 `WebSocketRoute<State>`。可将结果交给 `ctx.websocket.route()`，也可由目录工厂返回。同一个路径下的 `methods` 和 `events` 分别按名称分发。无效的命名方法、事件、中间件或回调会在构造端点时抛出 `TypeError`。两端共用枚举和 JSON 帧协议。 [消息规范](../websocket-shared/README.md#消息规范)

| `WebSocketMethodMode` | `handle(data, ctx)` 的输入与返回值 |
| --- | --- |
| `Unary`（默认） | 接收初始数据，返回单个业务结果或其 Promise。 |
| `ClientStream` | 接收初始数据和 `ctx.input` 上行异步流，返回单个业务结果或其 Promise。 |
| `ServerStream` | 接收初始数据，返回响应分片的 `AsyncIterable` 或其 Promise。 |
| `Bidi` | 接收初始数据和 `ctx.input`，返回响应分片的 `AsyncIterable` 或其 Promise。 |

命名端点使用 `WebSocketOptions.named` 中的独立上限。各字段接受 1 至 2,147,483,647 的整数，可单独覆盖。

| 命名端点选项 | 每连接默认值 | 行为 |
| --- | --- | --- |
| `maxPayload` | `4_194_304` 字节 | 单条入站 WebSocket 消息上限，包含协议 JSON 信封。超限时向客户端发送 `1009`。 |
| `maxBufferedBytes` | `8_388_608` 字节 | 分别限制入站事件与上行分片队列合计字节、以及本地发送积压。队列按消息编码后的字节数计算，发送计入帧头。超限以 `1013` 关闭。 |
| `maxQueuedMessages` | `4_096` 条 | 等待消费的事件与上行分片合计条数，超限以 `1013` 关闭。 |
| `maxConcurrentCalls` | `128` 个 | 同时执行的方法调用上限，额外的调用收到 `RESOURCE_EXHAUSTED`。已取消的任务在结束执行时释放名额。 |

消费、取消和关闭会释放对应队列的容量。应用可以通过 `use(websocket, { named: { maxConcurrentCalls: 32 } })` 自定义服务的命名调用上限。

- `WebSocketEndpointOptions` 可提供 `authorize`、`methods`、`events`、`middlewares`、`onOpen`、`onClose` 和 `onError`。`WebSocketEndpointContext` 提供鉴权后的 `connection.state` 和向当前连接发送事件的 `emit(name, data?): Promise<void>`。`onOpen(ctx)`、`onClose(ctx, info)` 在连接打开或关闭时异步通知，业务依赖的握手初始状态可以在 `authorize` 中准备。`onError(error, ctx)` 异步观察异常。这三个回调可以返回 `void` 或 `Promise<void>`。
- `WebSocketMethodDefinition<State, Schema, InputSchema>` 由 `mode`、`handle(data, ctx)` 及可选 Schema 组成。`schema` 校验启动数据，`inputSchema` 在消费时校验上行流块。`defineWebSocketMethod(method)` 根据传入的 Standard Schema 推导入参类型，返回方法定义供 `methods` 使用。实际校验在端点处理调用时执行。显式指定具体的 Schema 泛型时，需要同时传入对应的 Schema。 [Standard Schema](https://standardschema.dev/)
- `WebSocketMethodContext<State>` 包含本次调用的 `signal` 和端点的 `connection`、`emit()`。`WebSocketStreamingContext<State, Input>` 额外提供按需消费的 `input: AsyncIterable<Input>`，用于有上行流的方法。
- 事件的 `schema` 校验事件数据，`handle(data, ctx)` 接收校验后的输出。显式为事件指定具体的 Schema 泛型时，须同时提供对应的运行时 `schema`。无 Schema 的事件处理器接收 `unknown` 类型的原始数据。
- 端点定义时读取并捕获方法、流分片和事件的 Standard Schema 验证函数，后续调用复用这些函数并保留各自的 `this`。
- `middlewares` 是按声明顺序执行的 `WebSocketEndpointMiddleware` 数组，每项必须是函数。方法表、事件表和中间件链可省略，显式 `null` 会在端点声明时抛出 `TypeError`。`WebSocketMiddlewareContext` 提供 `kind`、`name`、解析后的 `data` 和调用上下文。中间件应在本次执行完成前最多调用一次 `next()`。分发器等待已启动的下游工作并传播未处理的异常。中间件可用 `await next()` 捕获下游异常。执行完成前未调用 `next()` 会拦截事件，方法收到 `REQUEST_BLOCKED`。输出流全部发送完后，`next()` 才完成。连接鉴权在握手阶段执行，分片、结束和取消由帧分发器处理。
- handler 和中间件可以抛出 `WebSocketEndpointError('FORBIDDEN')` 来指定公开错误，要求 `code` 是非空字符串、`message` 是字符串。其他异常通过 `INTERNAL_ERROR` 结束对应调用，原始异常交给 `onError`。取消后已启动的 Schema 验证、handler 和中间件下游工作发生独立异常时，仍交给 `onError`。
- 方法按调用 ID 独立运行，帧分发可以同时推进。事件保持入站顺序，即使中间件抛出异常，下一个事件也会等待已启动的下游工作结束。调用完成时，服务端在写入终态帧之前释放上行队列，随后到达的上行分片会被丢弃。取消或断线时，调用停止等待异步 Schema 校验和流读写。响应流迭代器通过 `return()` 发起清理。如果异步处理器随后才交出响应流，服务端会直接启动清理，跳过分片读取。独立的迟到读写和迭代器清理故障异步交给 `onError`。连接关闭时清空尚未处理的事件。应用可以把方法或连接的取消信号传给下游。 [可运行的调用与事件示例](../../skills/ainess/references/websocket.md#按文件装配命名端点)

## 按目录装配

把 `WebSocketRouteDirectoryOptions` 传给 `websocket` 的 `routes` 选项。`routes.inject` 声明工厂所需服务。插件等待这些服务和路由注册完成后才公开 `ctx.websocket`，装配错误通过 `Fiber.await()` 传播。直接使用 Cordis 时，把同一组选项传给 `ctx.plugin(websocket, options)`。启动期间调用 `Fiber.update()` 触发重启时，结束对旧模块导入的等待，按新配置启动。旧模块的顶层代码可以继续完成，旧批次跳过剩余导入和路由注册。

Framework 的固定参数和配置中心示例共用目录端点 `ws/echo.ws.mjs`。停机时框架先排空入口，再卸载路由和服务。 [两种应用配置](#应用装配)

在同一目录添加 `ws/named.ws.mjs` 可通过 `/ws/named` 提供命名调用。此文件沿用同步默认导出工厂，方法的 handler 可以异步工作。用命名客户端的 `call('echo', data)` 或 `stream('words')` 验证。 [命名客户端示例](../websocket-client/README.md#调用命名端点)

```js
import { defineWebSocketEndpoint, defineWebSocketMethod, WebSocketMethodMode } from '@ainess/websocket'

export default () => defineWebSocketEndpoint({
  methods: {
    echo: defineWebSocketMethod({ handle: data => data }),
    words: defineWebSocketMethod({
      mode: WebSocketMethodMode.ServerStream,
      async *handle() {
        yield 'hello'
        yield 'world'
      },
    }),
  },
})
```

对已安装的 WebSocket 服务，可以从 `@ainess/websocket/loader` 导入 `websocketRoutes({ directory, prefix?, extensions?, inject? })` 并独立挂载。插件自动注入 `websocket` 和 `inject` 指定的服务。`inject` 的每个位置须为非空服务名，包含空槽时抛出 `TypeError`，重复名称会合并。已有消费插件可直接 `await loadWebSocketRoutes(ctx, { directory, prefix?, extensions? })`，并在自己的 `inject` 声明所需服务。Loader 在传入的 Context 中解析服务、监听服务撤销并注册路由，支持 Cordis 隔离作用域。

目录加载将编码后的路径交给 WebSocket 服务，沿用手动注册的端点检查和生命周期。同一 Node.js 运行环境中，可以从不同的同版本安装加载 WebSocket 服务、命名端点、目录插件和独立或共享监听入口。

`directory` 必填，为路径或文件 URL，相对工作目录解析。Loader 递归扫描普通文件，`prefix` 默认空，扩展名默认为 `.js` 和 `.mjs`，文件后缀固定为 `.ws`。两种扩展名均使用以上 ESM 写法。TypeScript 源码通常编译到对应的 `.ws.js`，原生环境可用 `extensions` 替换扩展名列表。模块默认导出同步 `WebSocketRouteModule<State>`，接收注册方 `ctx` 并返回一个路由。工厂返回 Promise 或其他带有可调用 `then` 的值时，Loader 报告启动错误。

当扫描目录为 `ws/`、`prefix` 为 `/ws` 时，`ws/echo.ws.ts` 的编译产物映射到 `/ws/echo`。`index` 映射到所在目录，`(group)` 从路径中省略。静态路径使用 WebSocket URL 的路径编码，保留已写入的百分号转义。整批路径在导入前检查动态段、通配段、编码点段和重复路径。文件按相对路径顺序导入。注册冲突会撤回本批已经注册的路由。装配 Fiber 或依赖被撤销时，已开始的导入收尾，后续文件跳过。卸载装配 Fiber 时关闭本批路由上的连接。 [目录装配示例](../../skills/ainess/references/websocket.md#按文件装配命名端点)

## 验证

从仓库根目录运行 `pnpm test`。快速验证可以先运行 `pnpm --filter @ainess/websocket... run build`，再运行 `node --test packages/websocket/test/*.test.js`。[代理测试](test/proxy.test.js)使用真实 TCP、HTTP 和 TLS 验证请求头、协商、字节顺序、背压、取消和释放。配置中心测试使用真实 Watch、TCP 和 WebSocket，验证本地参数合并、同端口切换、绑定失败保留旧地址及停机。同一端口上的 Next.js 与业务 WebSocket 由 `pnpm --filter @ainess/http-next test:integration` 验证。
