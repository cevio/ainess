# @ainess/micro

按目录装配业务 RPC 方法，托管 Registry 发现与服务登记，并按服务名调用远程业务 RPC。Micro 合并同服务的并发发现请求，按 `host` 和 `port` 复用业务连接，并对持续失败的服务实例熔断。 [Registry 客户端](../registry-client/README.md)

| 装配方式 | `plugins` 中的提供者 | `entries` 中的监听器 |
| --- | --- | --- |
| [固定参数](#固定参数装配) | `use(micro, options)` | `use(microListener, options)` |
| [配置中心](#从配置中心装配) | `use(microFromConfig(location), overrides?)` | `use(microListenerFromConfig(location), overrides?)` |

## 快速开始

宿主提供 `@ainess/framework`、`@ainess/micro`、`@ainess/rpc` 和兼容的 `@deepseek-ai/cordis`。将以下 RPC 方法保存为 `rpc/echo.rpc.mjs`。

```js
import { RpcMode } from '@ainess/rpc'

/** @type {import('@ainess/micro/controllers').MicroControllerModule} */
const echo = () => ({ mode: RpcMode.Unary, handle: ({ data }) => data })
export default echo
```

### 固定参数装配

从 `@ainess/micro` 导入 `micro` 和 `microListener`，直接传入 Registry、Controller 目录、服务 ID 和监听地址。将下面的配置保存为 `ainess.config.mjs`。这组参数随应用启动加载。

```js
import { defineApp, use } from '@ainess/framework'
import { micro, microListener } from '@ainess/micro'

const host = '127.0.0.1'
const service = 'demo'

export default defineApp({
  plugins: [
    use(micro, {
      registry: { host, port: 9900, listen: true },
      services: [service],
      controllers: { directory: new URL('./rpc/', import.meta.url), prefix: service },
    }),
  ],
  entries: [
    use(microListener, { host, port: 3001 }),
  ],
})
```

`app.start()` 等待 Registry 连接、业务监听和服务登记。启动后可用 `running.ctx.micro.request('demo', 'demo.echo', new TextEncoder().encode('hello'))` 发起调用，最后等待 `running.stop()`。连接独立 Registry 时，把 `registry` 的 `host`、`port` 配为该实例的地址并省略 `listen`。 [独立 Registry 装配](../../skills/ainess/references/micro.md#通过-micro-调用已登记服务)

## 复用 Registry

应用已经安装 Registry 插件时，用 `microWithRegistry()` 注入同一作用域的 `registryClient`。以下配置复用一个 Registry 控制连接，并用前面示例的 `rpc/echo.rpc.mjs` 提供业务方法。

```js
import { defineApp, use } from '@ainess/framework'
import { microListener, microWithRegistry } from '@ainess/micro'
import { registry } from '@ainess/registry-client'

const host = '127.0.0.1'
export default defineApp({
  plugins: [
    use(microWithRegistry({
      services: ['demo'],
      controllers: { directory: new URL('./rpc/', import.meta.url), prefix: 'demo' },
    })),
    use(registry, { address: { host, port: 9900 } }),
  ],
  entries: [use(microListener, { host, port: 3001 })],
})
```

Registry 插件可以晚于 Micro 安装。Micro 等待注入就绪，经 `Fiber.await()` 传播启动错误。单独卸载 Micro 会清理业务客户端和它安装的目录及服务 ID，Registry 控制连接由提供者管理。Registry 撤销时，Cordis 撤销依赖它的 Micro 实例。

## 自定义服务发现

在应用中运行 `pnpm add @ainess/micro @ainess/rpc @deepseek-ai/cordis@4.1.0`。下例通过固定的发现地址发起两个业务调用，可保存为 `micro.mjs` 后运行。

```js
import { createMicroClient } from '@ainess/micro'
import { RpcMode, RpcServer } from '@ainess/rpc'

const provider = await RpcServer.listen({
  host: '127.0.0.1',
  port: 0,
  methods: [
    {
      name: 'orders.echo',
      mode: RpcMode.Unary,
      handle: ({ data }) => data,
    },
    {
      name: 'orders.watch',
      mode: RpcMode.ServerStream,
      async *handle() {
        yield new TextEncoder().encode('updated')
      },
    },
  ],
})
const client = createMicroClient({
  discovery: {
    async pick({ service, exclude }) {
      const address = provider.address
      const excluded = exclude?.some(({ host, port }) => host === address.host && port === address.port)
      return service === 'orders' && !excluded ? address : null
    },
  },
})

try {
  const replies = await Promise.all(['first', 'second'].map(value =>
    client.request('orders', 'orders.echo', new TextEncoder().encode(value)),
  ))
  console.log(replies.map(reply => new TextDecoder().decode(reply)))
} finally {
  await client.close()
  await provider.close()
}
```

`createMicroClient()` 接受应用提供的发现对象。应用负责发现对象的生命周期，并在停机时等待客户端的 `close()`。 [Registry 与 Micro 装配示例](../../skills/ainess/references/micro.md)

## 公开接口

从 `@ainess/micro` 导入 `createMicroClient`、`micro`、`microWithRegistry`、`microListener`、`listenMicro` 及下表所涉及的类型。发现对象实现 `MicroDiscovery.pick({ service, exclude? }, options?)`，输入包含服务名和可选的只读地址数组，返回 `Promise<RpcAddress | null>`。符合条件的地址用 `{ host, port }` 表示。无候选实例时返回 `null`。Micro 传入可选的 `options.signal`，发现端可用它在查询超时或客户端关闭时取消查询。Registry 客户端会把信号传给实际的 RPC。

| 接口 | 契约 |
| --- | --- |
| `createMicroClient(options)` | 传入带 `discovery` 的 `MicroOptions`，返回 `MicroClient`。已有发现对象时调用，首次业务调用才选址和拨号。 |
| `micro(ctx, options)` | 返回 `Promise<void>` 的 Cordis 插件。用 `ctx.plugin(micro, options)` 或 `use(micro, options)` 装配，等待应用启动或 Fiber 就绪。`MicroPluginOptions` 接受 `registry`、可选的 `controllers` 和 `services`，并支持除 `discovery` 外的 `MicroOptions`。提供 `ctx.registryClient` 和 `ctx.micro`。启用 `registry.listen` 时还提供 `ctx.registryServer`。 |
| `microWithRegistry(options?)` | 返回注入既有 `registryClient` 的 Cordis 插件。`MicroWithRegistryOptions` 支持相同的客户端、`controllers` 和 `services` 选项。省略选项时提供使用默认设置的 `ctx.micro`。 |
| `microListener` | 接收可选 `MicroListenerOptions` 的 Cordis 入口插件，注入 `registryClient` 和 `microControllers`。在入口阶段绑定端口并登记服务，卸载时先注销，再关闭业务连接和监听。 |
| `listenMicro(options)` | 独立程序传入 `MicroServerOptions`，成功得到 `Promise<MicroServer>`。返回的 `address` 是实际 TCP 绑定地址，`close()` 结束登记和监听。调用方负责 Registry 连接。 |
| `client.request(service, method, data?, options?)` | 接收 `signal`、`input`、`onResponse`、`onFailure` 和 `timeoutMs`，按服务名选址和调用方法，返回 `Promise<Uint8Array>`。 |
| `client.stream(service, method, data?, options?)` | 接收 `MicroStreamOptions`，返回 `AsyncIterableIterator<Uint8Array>`，从首次读取起选址并发起流式调用。提前退出迭代会释放本次调用。 |
| `client.close()` | 停止该客户端接收调用，结束等待与拨号，关闭业务连接。返回可重复等待的 `Promise<void>`。 |

`service` 是 Registry 服务 ID，`method` 是远端方法的完整名称。`data` 为可选的 `Uint8Array`。需要传调用选项而没有初始数据时，将 `data` 传为 `undefined`。两类调用都支持用 `signal` 取消，或用 `input(signal)` 提供上传的 `AsyncIterable<Uint8Array>`。`onResponse()` 和 `onFailure(failure)` 观察业务 RPC 自身的响应和错误。`onFailure` 触发取消时，调用方仍收到已确定的调用错误。若取消时流处于暂停状态，下次读取会抛出该错误。Micro 的调用时限触发后，业务 RPC 可向观察器报告本地 `CANCELLED`，调用方通过 Promise 或迭代器收到 `DEADLINE_EXCEEDED`。选址阶段的错误由 Micro 直接返回。业务对象由应用编解码。 [RPC 调用与流式传输](../rpc/README.md#发起调用)

| `MicroOptions` | 默认值 | 用途 |
| --- | --- | --- |
| `discovery` | 必填 | 应用拥有的服务发现对象。 |
| `timeoutMs` | `5000` | 每次业务调用的总时限，单位为毫秒，覆盖按需选址、建连和业务调用。单次调用可以覆盖。 |
| `resolveTimeoutMs` | 客户端的 `timeoutMs` | 同一服务的共享选址总预算，单位为毫秒，涵盖最多两次发现及整个连接等待过程。单次调用的时限和取消信号只控制各自等待。 |
| `connectTimeoutMs` | `5000` | 单次发现阶段和每个实际业务拨号各自的时限，单位为毫秒。业务拨号包含 TCP 建连和 RPC 握手，另受 RPC 层 10 秒时限约束，两个时限以先到者为准。 |
| `idleTimeoutMs` | `60000` | 空闲业务连接的回收时限，单位为毫秒。 |
| `routeTtlMs` | `30000` | 服务与地址关联的有效期，单位为毫秒。从确认地址有可用连接时开始计时。下一次使用到期路由时重新发现。 |
| `staleRouteMs` | `30000` | 发现暂时失败时，允许继续使用旧路由的最长时长，从路由到期时计算，单位为毫秒。设为 `0` 可关闭回退。 |
| `circuitBreaker` | 启用 | 业务熔断配置。可传入 `MicroCircuitBreakerOptions` 覆盖默认值，或传入 `false` 关闭业务熔断。 |
| `onTiming` | 省略 | 可选的 `(event: MicroTimingEvent) => void`，用于观察发现、连接等待和业务 RPC 阶段。 |

数值选项接受 1 至 2,147,483,647 的整数，`staleRouteMs` 也接受 `0`。无效数值抛出 `RangeError`。`onTiming` 接受函数或 `undefined`，其他值会抛出 `TypeError`。服务名须为非空白字符串，发现返回的地址须包含非空白主机名与 1 至 65535 的整数端口。无效的服务名或发现地址以 `INVALID_ARGUMENT` 报告。

| `MicroRegistryOptions` | 用途 |
| --- | --- |
| `host`、`port` | 必填。连接 Registry 的地址。启用 `listen` 时是本地服务端监听地址，`port: 0` 由系统分配，控制连接使用实际端口。 |
| `listen` | 默认 `false`。设为 `true` 时，`micro` 启动并托管本进程的 Registry 服务端。 |
| `timeoutMs` | Registry 控制请求时限，默认 `5000` 毫秒，沿用 `RegistryOptions`。 |

| `MicroWithRegistryOptions` 和 `MicroPluginOptions` 的业务服务配置 | 用途 |
| --- | --- |
| `services` | 可选。Registry 服务 ID 列表，通过 `ctx.microServices` 提供给 `microListener`。调用方用其中的 ID 选址。 |
| `controllers` | 可选。按 `MicroControllerDirectoryOptions` 加载 Controller，等待工厂依赖及方法就绪后完成插件启动。 |

一个 Cordis 隔离作用域装配一组 `micro`。业务插件声明 `inject: ['micro']`。卸载时先释放 Micro 业务连接，再关闭 Registry 控制连接和本插件启动的 Registry 服务端。启动失败通过 `Fiber.await()` 传播。启动期间调用 `Fiber.update()` 触发重启时，旧装配结束等待并释放资源，再按新配置启动。 [Registry 配置与重连](../registry-client/README.md)

## 流式调用时限

`MicroStreamOptions` 支持 `signal`、`input`、`onResponse` 和 `onFailure`，并提供下面三个流式时限。数值均为毫秒，接受 1 至 2,147,483,647 的整数。总时限和首响应时限从首次读取开始。流的时限只作用于该次调用，共享选址使用客户端配置的 `resolveTimeoutMs`。

| `MicroStreamOptions` | 默认值 | 计时范围 |
| --- | --- | --- |
| `timeoutMs?: number \| false` | 客户端的 `timeoutMs` | 整次流调用，包括选址、建连与读取响应。传 `false` 关闭总时限计时器。 |
| `firstResponseTimeoutMs?: number` | 省略 | 从首次读取，覆盖选址与建连，直到首个 `DATA` 或正常结束 `END`。 |
| `readIdleTimeoutMs?: number` | 省略 | 首响应之后，每次后续 `next()` 等待结果的时长。调用者暂停读取的时间不计入，上传流进度不刷新这个时限。 |

上述流式时限到期时，迭代器抛出 `RpcError`，其 `code` 为 `DEADLINE_EXCEEDED`，`cause.phase` 为 `total`、`first-response` 或 `read-idle`。调用者通过 `signal` 主动取消时收到 `CANCELLED`。提前结束迭代同样释放该次调用。

RPC 在接受完整的成功响应帧时检查适用的时限，包括单响应的 `END`、流的 `DATA` 与正常结束 `END`。检查先于响应观察器执行，观察器耗时不会改变该帧的结果。首响应或读取等待在对应帧被接受时结束。

将以下调用加入[自定义服务发现](#自定义服务发现)示例的 `try` 块，可调用同一提供方的 `orders.watch` 并输出 `updated`。

```js
const updates = client.stream('orders', 'orders.watch', undefined, {
  timeoutMs: false,
  firstResponseTimeoutMs: 3_000,
  readIdleTimeoutMs: 10_000,
})

for await (const chunk of updates) {
  console.log(new TextDecoder().decode(chunk))
}
```

## 按目录装配 RPC 方法

从 `@ainess/micro/controllers` 导入 `microControllers`、`loadMicroControllers`、`MicroControllerDirectoryOptions`、`MicroControllersOptions`、`MicroControllerModule` 和 `MicroControllerDefinition`。

通常在 `micro` 插件内配置 `controllers`，并用 Cordis 的 `inject` 格式声明工厂所需的服务。单独装配时可调用 `microControllers(options: MicroControllerDirectoryOptions)` 创建目录插件。目录加载成功后，插件提供 `ctx.microControllers: readonly Readonly<RpcMethod>[]`。每个 Cordis 隔离作用域安装一个提供者，停用时由 Cordis 撤销服务。装配错误通过 `Fiber.await()` 传播。 [Framework 装配示例](#快速开始) · [Registry 与 Micro 完整示例](../../skills/ainess/references/micro.md#通过-micro-调用已登记服务)

在业务插件内直接装配时，由调用方声明工厂需要的服务，并等待 `loadMicroControllers(ctx, options: MicroControllersOptions)` 返回的 `Promise<readonly Readonly<RpcMethod>[]>`。每个方法记录都已冻结。升级后需要调整目录方法名时，优先使用 `prefix` 或调整文件路径。三种装配方式共用文件加载规则。

| `MicroControllersOptions` | 用法 |
| --- | --- |
| `directory` | 必填。传入目录字符串或 `file:` URL。相对字符串以工作目录为基准。用 `new URL('./controllers/', import.meta.url)` 可定位到入口旁的目录。 |
| `prefix` | 可选。点分方法名前缀，如 `orders.v1`。一次目录加载共用已校验的前缀。服务发现键由应用独立指定。 |
| `extensions` | 可选。替换默认扩展名列表 `['.js', '.mjs']`。加载文件必须能由宿主的 Node.js 模块加载器导入。 |

`MicroControllerDirectoryOptions` 在表中选项之外包含可选的 Cordis `inject`。交给 `microControllers(options)` 或插件的 `controllers` 时声明工厂依赖。直接调用 `loadMicroControllers(ctx, options)` 时，在拥有这个调用的 Fiber 上声明依赖。

Loader 从指定目录递归扫描，按相对路径排序，默认匹配普通文件 `*.rpc.js` 和 `*.rpc.mjs`。两个后缀使用相同的文件写法，在使用 ESM 的项目中也可将下文 `.rpc.mjs` 文件保存为 `.rpc.js`。默认导出是接收 Cordis `Context` 的同步工厂 `MicroControllerModule`，每个工厂返回一个 `{ mode, handle }` 定义。`MicroControllerDefinition` 沿用四种 `RpcMode` 与处理函数的类型对应关系，处理函数接收原生 RPC 调用上下文和 `signal`。流式输入与输出沿用 `@ainess/rpc` 的字节流。生产部署应将 `*.rpc.ts` 编译到扫描目录。 [RPC 模式与字节流](../rpc/README.md#发起调用)

例如在快速开始的 `rpc/` 下增加 `watch.rpc.mjs`。对应方法名为 `demo.watch`，调用方用 `stream()` 读取结果。

```js
import { RpcMode } from '@ainess/rpc'

/** @type {import('@ainess/micro/controllers').MicroControllerModule} */
const watch = () => ({
  mode: RpcMode.ServerStream,
  async *handle({ signal }) {
    signal.throwIfAborted()
    yield new TextEncoder().encode('updated')
  },
})

export default watch
```

文件路径决定方法名。静态段以点连接，`(group)` 目录省略，`index` 表示所在目录。以 `prefix` 为 `orders` 为例。

| 相对文件路径 | RPC 方法名 |
| --- | --- |
| `echo.rpc.mjs` | `orders.echo` |
| `(admin)/items/get.rpc.js` | `orders.items.get` |
| `items/index.rpc.js` | `orders.items` |
| `index.rpc.mjs` | `orders`，省略前缀时为 `index` |

方法名区分大小写，受 RPC 的 UTF-8 长度限制。路径参数和通配段会在加载时被拒绝，业务参数通过请求载荷传入。方法名发生变化属于 RPC 接口变更。 [文件路径语法](../loader/README.md#文件路由)

Loader 在装配阶段扫描目录并检查本批名称，名称冲突时报告两个文件。通过检查后才导入模块和执行工厂。路径、导入或定义错误会拒绝本批，模块相关错误包含文件路径。生命周期检查从调用 `loadMicroControllers()` 时开始。加载期间如果调用方失去必需服务，或调用方及其上层 Fiber 开始重启或卸载，加载以 `CANCELLED` 拒绝。若装配已经失败，释放临时监听期间发生的卸载仍保留原失败。启动中通过 `Fiber.update()` 切换目录，可在旧模块仍求值时装配新目录。旧装配停止等待已开始的原生导入，跳过剩余导入和工厂。原生导入本身继续求值。工厂应使用传入的 `ctx` 获取资源，由拥有资源的插件负责关闭。扫描目录为空时返回空数组。

应用可以合并多个目录的方法与手写定义，RPC 在绑定端口前校验整批注册。监听成功后，入口可以向 Registry 登记服务地址。入口持有监听器和登记，停机时注销并关闭监听器。`RpcServer.close()` 关闭连接并取消在途调用。目录加载本身只生成方法定义。 [RPC 方法注册与关闭](../rpc/README.md#注册与注销方法)

## 启动业务监听器

在 Framework 的 `entries` 数组中放入 `use(microListener, { host: '127.0.0.1', port: 3001 })`，登记所需的服务 ID 在 `micro.services` 中声明。直接使用 Cordis 时，可在 `micro` 就绪后调用 `await ctx.plugin(microListener, options).await()`。自行装配 Registry 和目录插件时，可在 `MicroListenerOptions.services` 提供服务 ID。监听器优先读取 `micro.services`，缺少服务 ID 配置时在绑定前报告错误。

运行期间，如果 Micro 服务 ID 的提供者被撤销或替换，监听器只注销被移除的服务 ID，并登记新增的 ID。两份配置共有且登记已确认的 ID 继续可被发现。注销前使用 Registry 的登记规则校验新列表并准备新增请求，登记时复用已校验的新增请求。校验失败时保留已确认的登记并记录错误。配置被替换时，监听器取消 Registry Client 队列中尚未开始的旧写入。已开始的写入结束后，监听器按确认结果和最新配置继续更新。若注销失败且结果未确认，最新配置仍需要的 ID 会重新登记，其余 ID 继续待注销。缺少提供者时使用 `MicroListenerOptions.services`。两种配置均缺失时暂停 Registry 登记，直到有新的提供者。更新登记期间保留 RPC 端口、连接和在途调用。Registry 暂时不可用、登记超时或控制连接因调用 ID 耗尽而轮换时，监听器按当前配置持续退避重试，配置被替换或卸载时中止这份配置的退避等待。当前配置的其他登记错误会写入日志。

监听主机依次取显式 `host`、去除首尾空白后非空的 `MICRO_HOST` 环境变量、自动选择的本机 IPv4。自动选址优先使用 Registry 控制连接采用的非环回本端 IPv4。当 Registry 通过环回或 IPv6 访问时，枚举并过滤 `198.18.0.0/15` 等网卡地址，只有多个候选时才用 `internal-ip` 辅助选址。只有环回接口时使用 `127.0.0.1`。存在多网卡歧义时可指定 `host` 或 `MICRO_HOST`。 [internal-ip](https://github.com/sindresorhus/internal-ip)

省略 `port` 或显式传入 `0` 时，系统在绑定时分配空闲端口。配置空字符串、`0.0.0.0` 或 `::` 时，在绑定前选定用于登记的本机 IPv4。显式的无效监听地址以 `INVALID_ARGUMENT` 拒绝。Registry 使用绑定前确定的主机和实际绑定端口，配置的主机名按原名称登记。 [系统分配端口](https://nodejs.org/api/net.html#serverlistenport-host-backlog-callback)

`onPeer` 与 `keepAliveInitialDelayMs` 沿用 `RpcServerOptions`。 [RPC 监听选项](../rpc/README.md)

Micro 1.3 移除了 `advertiseHost`。从 1.2 升级时，通过 `host` 或 `MICRO_HOST` 配置服务监听与登记地址。

程序化服务可直接调用 `listenMicro(options)`。`MicroServerOptions` 在监听选项之外需要 `registry` 和 `services`，并接受 `methods?` 和用于启动取消的 `signal?`。`services` 为此入口公布的服务 ID 列表，传入空列表可只监听。`methods` 为绑定前注册的 `readonly RpcMethod[]`。`registry` 可使用 `RegistryClient` 或提供 `localAddress`、`discovery.register()` 和 `discovery.unregister()` 的适配器。适配器没有本地地址时可用 `undefined`。返回的 `MicroServer` 提供实际 `address` 和 `close()`。多次调用 `close()` 共用同一个关闭任务，包含应用在注销回调中再次触发的调用。关闭时先注销，再关闭 RPC，调用方最后关闭 Registry 控制连接。 [Registry 登记接口](../registry-client/README.md#公开接口) · [配置中心程序化装配](../config-center-server/README.md#启动)

`Fiber.await()` 等待绑定及 Registry 确认。登记失败时关闭业务监听并传播错误。启动期撤销依赖或卸载入口及其上层 Fiber 会取消尚未完成的绑定。已发出的登记等待控制请求结束，确认的登记在关闭监听前注销。同时发生的独立 Registry 拒绝继续传播。 [Registry 登记示例](../../skills/ainess/references/micro.md#通过-micro-调用已登记服务)

## 从配置中心装配

复用[快速开始](#快速开始)中的 `rpc/echo.rpc.mjs`。应用额外安装可选 peer `@ainess/config-center-client`。下面的示例使用已经独立启动的 Registry（`127.0.0.1:9900`）和配置中心（`127.0.0.1:9910`）。启动配置中心时指定 `--host 127.0.0.1 --port 9910 --directory ./configs`，使首份配置在本应用的 Micro 启动前可读。 [启动 Registry 和配置中心](../config-center-server/README.md#启动)

| `@ainess/micro/config-center` | 参数和返回值 |
| --- | --- |
| `microFromConfig({ namespace, paths })` | 选择 YAML 中的 Micro 插件配置，返回放入 `plugins` 的 Cordis 插件。安装选项为可选的 `MicroOptionsOverrides`，在原生选项之外支持本地 `switchTimeoutMs`，允许按字段补充 `registry` 和 `controllers`。 |
| `microListenerFromConfig({ namespace, paths })` | 选择 YAML 中的监听和登记选项，返回放入 `entries` 的 Cordis 插件。安装参数接受可选 `MicroListenerOptions`，适合补充本地主机、服务 ID 或 `onPeer`。 |

`namespace` 对应配置文件名的 `.config.yaml` 前缀。`paths` 含一条路径时，选中的值须为选项对象。含多条路径时，每条路径的末段作为对应顶层选项的名称，各末段须唯一。 [订阅路径](../config-center-client/README.md#公开接口)

将两个地址写入 `./configs/micro.config.yaml`。命名空间 `micro` 对应文件名，`plugin` 和 `listener` 分别由两个适配器订阅。

```yaml
plugin:
  registry: { host: '127.0.0.1', port: 9900 }
listener:
  host: '127.0.0.1'
  port: 3001
```

将以下配置保存为 `ainess.config.mjs`。

```js
import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { microFromConfig, microListenerFromConfig } from '@ainess/micro/config-center'

export default defineApp({
  plugins: [
    use(configCenter({ address: { host: '127.0.0.1', port: 9910 } })),
    use(microFromConfig({ namespace: 'micro', paths: [['plugin']] }), {
      registry: { timeoutMs: 3_000 },
      services: ['demo'],
      controllers: { directory: new URL('./rpc/', import.meta.url), prefix: 'demo' },
    }),
  ],
  entries: [
    use(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] }), {
      keepAliveInitialDelayMs: 5_000,
    }),
  ],
})
```

`app.start()` 等待首份配置、Registry 连接、监听和登记。启动后仍可用 `running.ctx.micro.request('demo', 'demo.echo', input)` 调用同一方法，停机时等待 `running.stop()`。

`use()` 的第二个参数可省略。普通对象按字段合并，数组整体替换，本地 `undefined` 沿用 YAML。调用计时和 `onPeer` 等回调可从代码传入。两个适配器可分别与固定参数入口组合使用。监听器先取所属 Cordis 作用域中的 `microServices`，再回退到监听器配置中的 `services`。使用独立的 `microControllers()` 时，Micro 配置省略 `controllers`，监听器沿用独立目录的方法。隔离作用域可以提供自己的 Registry、Controller 和服务 ID。共享 Registry 的监听器随 Registry 切换，继续使用已注入的独立 Controller 和服务 ID。注入的服务 ID 变化遇到临时 Registry 错误时，两种监听器都会重试最新的服务 ID。

候选 Controller 从同一个作用域注入候选 `microServices` 和嵌入式 `registryServer`。Controller 声明 `microServices` 依赖时，服务 ID 变化会重新装配 Controller。配置变更移除本插件仍被 Controller 依赖的值时，会保留当前配置并报告错误。

配置式插件和监听器用 `applyWithConfig` 订阅及调度更新。Micro 准备候选 Registry、客户端及 Controller，再协调所管理监听器的登记和方法切换。运行中共用的服务 ID 继续可发现。新的登记确认后才撤销旧登记。Registry 可能在返回确认前提供新登记的地址。此时原监听器继续使用原有方法，新绑定的地址在切换提交前拒绝业务 RPC 连接。候选无效、登记失败或地址无法绑定时，Micro 报告错误并继续使用原入口。`microFromConfig()` 的本地 `switchTimeoutMs` 默认 `30_000`，控制运行期候选的准备时间。首份配置沿用应用启动期限。地址更新先绑定并登记新入口，再关闭旧入口。地址不变时，已接受的入站 RPC 在旧 Controller 作用域完成，后续配置可继续应用。共享资源保留至最后一代结束使用。后台退役失败写入 Micro 日志。连接保活参数只影响随后接入的 TCP 连接。旧出站客户端关闭时取消其尚未完成的调用。 [配置中心客户端](../config-center-client/README.md)

应用停止时取消未提交的切换、撤销登记并关闭监听及连接。已发送的登记等待确认，再撤销已确认的新登记。依赖当前连接的插件完成清理后，Micro 关闭连接。应用的 RPC 处理函数应响应 `signal` 取消，停机清理无需等待忽略取消的旧处理函数自行结束。

同一嵌入 Registry 从端口 `0` 改为当前实际端口时会复用监听，控制连接选项相同时也会复用原连接。关闭 `registry.listen` 时需提供独立 Registry 的地址。外部候选与 Micro 仍持有的嵌入 Registry 同端口时，Micro 会检查主机名当前解析出的地址、等价的 IP 地址及通配监听覆盖的本机接口地址。候选指向仍在监听的嵌入实例时保留当前配置并报告错误，也包括正在等待旧 RPC 调用结束的实例。切换到不同的 Registry 时，Micro 撤销旧 `registryServer` 注入，等待其依赖完成清理后再关闭旧监听。撤销 `microServices` 时，原消费者清理期间仍可读取其注入的服务 ID。

## 并发、切换和关闭

- Micro 按需建立业务连接。在地址有效期内复用可用连接。到期后，同一服务的并发调用共用一次选址。新查询确认同一地址时可以继续使用原连接，其他服务的路由与连接可以继续使用。同一地址的并发使用共用一次拨号。
- Registry 暂时不可用、发现超时或控制连接因调用 ID 耗尽而轮换时，可在 `staleRouteMs` 范围内暂用仍符合冷却和熔断条件的已连接地址。备用发现暂时失败时，先给已发起的首次拨号用完剩余选址预算，成功则优先使用该连接。反复失败不会延长旧地址的使用时限。明确返回无候选后，结束已失效候选的回退资格。回退使用当前调用的剩余时间，发现耗尽本次调用时限时返回超时。应用可将 `resolveTimeoutMs` 设得短于调用时限，为首次回退留出业务调用时间。
- 调用 ID 耗尽后，新调用可使用同一地址的新连接。旧连接在在途调用结束后关闭。
- 冷路径的发现和连接等待共用 `resolveTimeoutMs`。第一次连接等待最多使用当时剩余预算的一半，按毫秒向下取整且至少 1 毫秒。第一次拨号失败或等待到期时，将该地址放进 `exclude`，用剩余预算最多再选一次。第二次连接等待可使用全部剩余预算。
- 如果首次拨号在第二次发现或连接等待期间成功，选址可立即使用该连接，并取消备用查询或等待。备用查询返回 `null`、查询拒绝或备用连接失败时，可用剩余预算继续等待已发起的首次拨号。自定义发现返回的地址须通过校验，无效地址以 `INVALID_ARGUMENT` 报告。内置 Registry 直接交付已准备的地址。每轮最多发现两次、启动两个拨号任务。继续等待时复用原拨号任务，按地址共享的实际拨号受自身期限约束。
- 单次发现或共享选址到期会结束相应的等待，并通过 `options.signal` 通知发现端。Micro 丢弃迟到的地址，发现端负责停止自身的查询。按地址共享的实际拨号可继续，受自身的时限和客户端生命周期约束。握手完成时若拨号时限已到，Micro 关闭该连接并按建连失败处理。地址没有其他已建立的业务连接时，实际建连失败或最后一条连接意外断开会触发 5 秒本地冷却。无可达实例时返回 `UNAVAILABLE`。选址任务失败后，同服务通常等 200 毫秒再查找，若地址冷却更早结束，可在冷却结束后再次查找。
- 每轮选址确认第一个就绪的地址。若本轮未确认地址且该服务仍未开始下一轮，迟到的共享拨号可以供后续调用复用。其余拨号仍可完成地址级连接，由查询到该地址的服务复用。
- 业务 RPC 最多发起一次。RPC 提交初始请求前检查适用的总时限和首响应时限，即使请求已因 TCP 背压或窗口额度不足而排队。提交后，成功响应受适用的读取时限约束。已经收到的对端错误可直接返回给调用方。
- 单个调用取消或超时只结束自己的等待和调用。同一选址任务中的其他调用仍可继续。主动取消用 `CANCELLED` 报告，超时用 `DEADLINE_EXCEEDED` 报告。单响应调用已收到的对端错误会直接返回给调用方。
- 空闲业务连接达到回收时限后关闭。关闭客户端会等待它持有的业务 socket 全部关闭，发现对象和控制连接由应用关闭。服务提供方在业务监听器就绪后调用 Registry 的 `register()`，在停止时注销并关闭监听器。

## 调用阶段计时

配置 `onTiming(event)` 后，Micro 在实际执行的阶段结束时报告 `MicroTimingEvent`。每个事件包含服务名 `service`、阶段 `phase`、阶段耗时 `elapsedMs`（毫秒）和 `outcome`（`success` 或 `failure`）。失败时可附带阶段捕获的原始 `error`。

| `phase` | 额外字段 | 计时范围 |
| --- | --- | --- |
| `discovery` | `attempt`，从 `1` 开始 | 一次发现查询。`pick()` 正常返回 `null` 时也记为 `success`。 |
| `connect` | `attempt`，从 `1` 开始 | 每次等待拨号的时间。备用连接失败后继续等待首次拨号时，备用连接等待和恢复等待分别报告 `attempt: 2`。 |
| `rpc` | `method` | 单响应调用直到返回或失败。流式调用直到首次读取完成，包括首个元素、正常空流或失败。 |

直接复用可用连接时只执行 RPC 阶段。同服务的并发调用可共用发现与连接等待，排查单次调用的总耗时应在调用方单独测量。计时回调抛出的异常或返回的拒绝会被忽略。RPC 阶段报告失败后，计时回调触发的取消会保留已确定的调用错误。

## 业务熔断

每个客户端独立按 `service`、`host` 和 `port` 记录业务熔断。同一地址承载多个服务时，一个服务实例熔断后，其余服务可继续复用该地址的连接。拨号失败和意外断线仍由地址冷却处理。

| `MicroCircuitBreakerOptions` | 默认值 | 用途 |
| --- | --- | --- |
| `windowMs` | `10000` | 样本滑动窗口，单位为毫秒。使用十个等长时间桶，样本最多比精确窗口提前一个桶过期。 |
| `minimumCalls` | `10` | 判断失败率所需的有效样本数。 |
| `failureRateThreshold` | `50` | 打开熔断的失败率阈值，接受 1 至 100 的整数百分比。 |
| `openMs` | `5000` | 打开熔断后跳过实例的时长，单位为毫秒。 |
| `minTimeoutSampleMs` | `1000` | 普通单响应请求提交到 socket 后，要计入本地超时样本所需的最短等待时长，单位为毫秒。 |

样本达到 `minimumCalls` 且失败率达到阈值时打开熔断。单响应成功、流收到首个响应或正常空流结束记为成功。远端返回的 `UNAVAILABLE` 或 `DEADLINE_EXCEEDED` 记为失败。普通单响应请求超时时，若从提交到 socket 至截止时间之间已等待至少 `minTimeoutSampleMs`，也记为失败。每次流式调用最多记录一个样本。取消、参数错误、服务发现错误和连接失败由各自的调用或连接流程处理。

熔断打开时跳过该实例，优先复用同名服务其他实例的可用连接，需要发现时把该实例地址加入 `exclude`。冷却后，已有连接的恢复实例优先接受一个实际业务调用试探。试探期间其他调用仍走可用实例，在没有备选时按选址结果返回错误。试探成功重新放行，失败重新进入冷却，取消等未计入样本的结果释放试探资格。地址没有可用连接时，在下次需要发现时由 `pick()` 按需选址和拨号。冷却在查询期间结束时，共享选址可在剩余的选址机会内重新考虑该地址。已发出的业务调用各自结束，结果直接交给调用方。

## 验证

从仓库根目录运行 `pnpm --filter @ainess/micro... run build` 和 `node --test 'packages/micro/test/*.test.js'`，验证目录加载、取消、真实 TCP 业务调用、Registry 登记与入口清理。运行 `pnpm test` 检查类型并运行整个工作区的测试。
