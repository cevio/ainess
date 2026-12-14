# @ainess/micro

`microListener` 和程序化 `listenMicro(options)` 依次使用显式 `host`、非空的 `MICRO_HOST`、自动选择的本机 IPv4。自动选址优先使用 Registry 连接的非环回本端 IPv4。Registry 在本机环回或通过 IPv6 访问时，通过本机网卡补充选址，仅在多个候选时调用 `internal-ip`。省略 `port` 或传入 `0` 时由系统分配端口。显式空字符串表示通配绑定，其他地址按 RPC 监听规则校验。 [监听与登记](https://github.com/cevio/ainess/blob/main/packages/micro/README.md#启动业务监听器) · [远端配置示例](config-center-client.md#运行-micro-和配置中心)

`listenMicro(options)` 的 `registry` 可传 `RegistryClient` 或只提供 `localAddress`、`discovery.register()` 与 `discovery.unregister()` 的适配器。`close()` 先注销再关闭 RPC，多次调用共用同一个关闭任务。

`microListener` 优先采用 Micro 提供的服务 ID。提供者撤销或替换时，入口先校验新列表并准备新增请求，再注销被移除的 ID，把已准备的请求交给 Registry 客户端登记，并保留共有 ID、RPC 端口和连接。校验失败时保留已确认的登记。Registry Client 队列中尚未开始的旧写入会被取消。注销失败且结果未确认时，重新登记最新配置仍需要的 ID。Registry 暂时不可用、登记超时或控制连接因调用 ID 耗尽而轮换时，持续重试最新配置，配置替换或卸载取消旧配置的退避。没有提供者时可使用 `MicroListenerOptions.services`。两者均缺失时，首次启动在绑定端口前报错。运行中的监听器暂停 Registry 登记，保留原有端口和连接，直到新的提供者就绪。

在 Cordis 中用 `micro` 配置 `registry: { host, port }`，它提供 `ctx.micro` 与 `ctx.registryClient`。业务插件声明 `inject: ['micro']`，从 `ctx.micro` 调用 `request(service, method, data?, options?)` 或 `stream(service, method, data?, options?)`。同服务的首次并发调用共享选址，同地址共享拨号和可用连接。Micro 按需建立业务连接，RPC 用字节窗口调度同一连接上的请求。建连失败时使用 `exclude` 再选一次。Micro 通过 `pick(query, options?)` 的 `options.signal` 传递共享选址取消。应用自行管理发现对象时，调用 `createMicroClient({ discovery })` 并在停机时等待 `close()`。 [Micro 手册](https://github.com/cevio/ainess/blob/main/packages/micro/README.md)

已单独安装 Registry 时，用 `use(microWithRegistry({ controllers, services }))` 复用同一作用域的 `ctx.registryClient`。该入口等待注入就绪，卸载时清理自己的业务客户端与目录，控制连接由 Registry 提供者管理。纯调用方可用 `use(microWithRegistry())`。 [复用 Registry 的配置示例](https://github.com/cevio/ainess/blob/main/packages/micro/README.md#复用-registry)

Micro 默认按服务和地址记录业务熔断。打开熔断后跳过该实例，另选地址时用 `exclude`。冷却后用单个实际业务调用试探，已发出的调用独立结束。应用可用 `circuitBreaker` 配置阈值，或传 `false` 关闭业务熔断。 [Micro 业务熔断](https://github.com/cevio/ainess/blob/main/packages/micro/README.md#业务熔断)

`timeoutMs` 默认 `5000` 毫秒，覆盖一次调用的选址、建连和业务响应，可逐次覆盖。共享选址用独立的 `resolveTimeoutMs` 总预算，默认取客户端的 `timeoutMs`，覆盖最多两次发现及整个连接等待过程。第一次最多等待当时剩余预算的一半，按毫秒向下取整且至少 1 毫秒。失败或等待到期时把地址加入 `exclude`，使用剩余预算再选一次。若首次拨号在第二次发现或连接等待期间成功，选址可立即使用该连接，并取消备用查询或等待。备用查询返回 `null`、查询拒绝或备用连接失败时，可用剩余预算继续等待已发起的首次拨号。自定义发现返回无效地址时以 `INVALID_ARGUMENT` 报告，Registry 的已准备地址可直接用于拨号。每轮最多发起两次发现和两个实际拨号任务。

`routeTtlMs` 默认 `30000` 毫秒，从确认地址有可用连接时起计时，到期后下一次调用重新发现。同服务并发调用共享选址，查到同一地址时可以复用原来的 TCP 连接。发现暂时失败时可在到期后最多使用 `staleRouteMs` 毫秒的旧连接，默认 `30000`，设为 `0` 可关闭回退。Registry 控制连接因调用 ID 耗尽而轮换也适用该规则。备用发现暂时失败时，仍优先等待预算内的首次拨号。明确无候选时结束旧路由的回退。回退只使用当前调用的剩余时间，配置更短的 `resolveTimeoutMs` 可给首次回退留出业务调用时间。

`connectTimeoutMs` 默认 `5000` 毫秒，约束单次发现和每个实际业务拨号。单次发现超时会通过 `options.signal` 取消查询并丢弃迟到的地址。业务拨号包含 TCP 建连和 RPC 握手，另受 RPC 层 10 秒时限约束，两个时限以先到者为准。握手完成时若拨号时限已到，关闭该连接并按拨号失败处理。选址到期结束当前等待，按地址共用的实际拨号继续遵循自身期限。调用者取消只结束本次调用，业务 RPC 在原有时限内最多发起一次。业务连接空闲时按 `idleTimeoutMs` 回收，默认 `60000` 毫秒。调用 ID 用尽时可建立新连接，旧连接在在途调用结束后退出。 [RPC 连接生命周期](rpc.md)

每轮选址确认第一个就绪的地址。同一轮未确认地址且没有更新一轮选址时，后续调用可以复用迟到拨号。其余拨号完成后，连接仍可按地址复用。

排查冷路径耗时时，可通过 `onTiming(event)` 接收 `MicroTimingEvent`。事件包含 `service`、`phase`、`elapsedMs` 和 `outcome`，失败时可带原始 `error`。`discovery` 和 `connect` 阶段带从 `1` 起的 `attempt`。每个 `connect` 事件对应一段拨号等待，备用连接失败后继续等待首次拨号时，两段等待均为 `attempt: 2`。`rpc` 阶段带 `method`，计至单响应结果或首次流读取结束。观察器只报告实际执行的阶段，共享选址的阶段可能同时服务多个调用。计时回调的异常或拒绝由 Micro 忽略。RPC 阶段报告失败后，计时回调触发的取消会保留已确定的调用错误。 [计时事件契约](https://github.com/cevio/ainess/blob/main/packages/micro/README.md#调用阶段计时)

流式调用使用 `MicroStreamOptions`，其 `timeoutMs` 默认为客户端的 `timeoutMs`，传 `false` 关闭整次流的时限。`firstResponseTimeoutMs` 从首次读取开始，覆盖选址、建连，直到首个 `DATA` 或正常 `END`。`readIdleTimeoutMs` 在首响应后按每次等待中的 `next()` 计时，消费者暂停读取的时长不计入，上传进度不刷新时限。两个阶段时限均可省略，配置数值时使用 1 至 2,147,483,647 范围内的整数毫秒。Micro 的流式时限到期时报告 `DEADLINE_EXCEEDED`，`cause.phase` 分别为 `total`、`first-response` 或 `read-idle`。调用者主动取消用 `CANCELLED` 报告。 [流式调用时限与示例](https://github.com/cevio/ainess/blob/main/packages/micro/README.md#流式调用时限)

单响应和流式调用都在接受完整的成功响应帧前检查适用的时限，检查先于响应观察器执行。首响应或读取等待在对应帧被接受时结束。`onFailure` 内触发取消时，调用方仍收到已确定的调用错误。若取消时流处于暂停状态，下次读取会抛出该错误。 [RPC 调用选项](rpc.md)

## 启动业务监听器

在 Framework 的 `plugins` 数组中用 `micro` 配置 Registry、`controllers` 和 `services`。在 `entries` 数组中放入 `use(microListener, { host: '127.0.0.1', port: 3001 })` 启动监听并登记。通配监听在绑定前选定用于登记的本机 IPv4。登记使用 `micro.services` 的服务 ID、绑定前确定的主机和实际绑定端口。`onPeer` 和 `keepAliveInitialDelayMs` 沿用 RPC 的选项。设 `registry.listen: true` 可让 `micro` 在同一进程启动 Registry，省略时连接配置中的实例。 [选项和生命周期](https://github.com/cevio/ainess/blob/main/packages/micro/README.md#启动业务监听器)

## 通过 Micro 调用已登记服务

宿主提供 `@ainess/framework`、`@deepseek-ai/cordis`、`@ainess/registry-server`、`@ainess/rpc` 和 `@ainess/micro`。在应用目录创建 `controllers/echo.rpc.mjs`。

```js
import { RpcMode } from '@ainess/rpc'

/** @type {import('@ainess/micro/controllers').MicroControllerModule} */
const echo = () => ({
  mode: RpcMode.Unary,
  handle: ({ data }) => data,
})

export default echo
```

将下例保存为同一应用目录中的 `micro-registry.mjs`，运行 `node micro-registry.mjs`。两份应用配置使用同一个 Registry，业务监听登记系统分配的端口。

```js
import assert from 'node:assert/strict'
import { defineApp, use } from '@ainess/framework'
import { micro, microListener } from '@ainess/micro'
import { RegistryServer } from '@ainess/registry-server'

const host = '127.0.0.1'
const directory = await RegistryServer.listen({ host, port: 0 })
const address = directory.address
let provider
let consumer

try {
  provider = await defineApp({
    plugins: [
      use(micro, {
        registry: address,
        services: ['orders'],
        controllers: {
          directory: new URL('./controllers/', import.meta.url),
          prefix: 'orders',
        },
      }),
    ],
    entries: [
      use(microListener, { host, port: 0 }),
    ],
  }).start()

  const running = await defineApp({
    services: false,
    plugins: [use(micro, { registry: address })],
  }).start()
  consumer = running

  const replies = await Promise.all(['first', 'second'].map(value =>
    running.ctx.micro.request('orders', 'orders.echo', new TextEncoder().encode(value)),
  ))
  const decoded = replies.map(reply => new TextDecoder().decode(reply))
  assert.deepEqual(decoded, ['first', 'second'])
  console.log(decoded)

  await provider.stop()
  assert.deepEqual(await running.ctx.registryClient.discovery.list({ service: 'orders' }), [])
} finally {
  try {
    await provider?.stop()
  } finally {
    try {
      await consumer?.stop()
    } finally {
      await directory.close()
    }
  }
}
```

示例输出 `['first', 'second']`，并检查提供方停止后 Registry 查询为空。`microListener` 先绑定再登记，确认后应用才就绪。调用方的两个请求共用首次选址和拨号，各自发送 RPC。停机时 `microListener` 先注销服务，再关闭业务监听。`micro` 先回收所有业务连接，再关闭 Registry 控制连接。 [Registry 登记与恢复](registry-client.md)

`micro.controllers` 接受 `{ directory, prefix?, extensions?, inject? }`，等待工厂依赖和方法就绪。`inject` 使用 Cordis 的依赖声明格式。单独装配时可用 `microControllers(options)` 提供 `ctx.microControllers`，供监听入口注入。每个隔离作用域安装一个提供者。程序化装配可以直接等待 `loadMicroControllers(ctx, options)` 返回方法列表。方法记录已冻结，可用 `prefix` 或文件路径调整方法名。

目录默认扫描 `*.rpc.js` 和 `*.rpc.mjs`。文件默认导出接收 `ctx` 的同步工厂，返回单个 `{ mode, handle }`。文件的静态段和可选前缀连成点分方法名，`(group)` 目录省略，`index` 表示所在目录。`services` 中的 ID 独立用于 Registry 选址。方法名和批次冲突先于导入检查。加载期间如果调用方失去必需服务，或调用方及其上层 Fiber 开始重启或卸载，加载以 `CANCELLED` 拒绝。运行时通过 `RpcServer.listen({ methods })` 一次注册全部方法。 [Controller 契约](https://github.com/cevio/ainess/blob/main/packages/micro/README.md#按目录装配-rpc-方法) · [通用 Loader](loader.md)

启动中用 `Fiber.update()` 切换目录时，新目录可以在旧原生模块仍求值期间完成装配。旧装配跳过后续文件和工厂。装配已经失败时，释放临时监听期间的卸载保留原失败。

## 从配置中心装配

在应用的 `plugins` 先装配独立可达的 `configCenter()`，再调用 `use(microFromConfig({ namespace: 'micro', paths: [['plugin']] }), overrides?)`。在 `entries` 用 `use(microListenerFromConfig({ namespace: 'micro', paths: [['listener']] }), overrides?)` 配置业务监听。两者从 `@ainess/micro/config-center` 导入。YAML 提供选项片段，本地参数可补充 Registry 超时、Controller 路径、服务 ID 和原生回调。也可省略 `controllers`，独立装配 `microControllers()`。监听器按 Cordis 作用域读取 Registry、Controller 和服务 ID。服务 ID 和 Controller 可在原监听上切换，新的地址和 Registry 完成候选绑定与登记再生效。 [Micro 手册](https://github.com/cevio/ainess/blob/main/packages/micro/README.md#从配置中心装配)

新绑定的地址在切换提交前拒绝业务 RPC 连接。候选准备或登记失败时沿用当前入口。`switchTimeoutMs` 可用 `use()` 本地参数设置，默认 `30_000` 毫秒，限制运行期候选准备。初次装配使用应用启动期限。已注入的服务 ID 变化遇到临时 Registry 错误时会重试最新值。候选 Controller 注入同一候选的服务 ID 和嵌入式 Registry。监听地址不变时，已接受的入站调用继续使用原 Controller 和其依赖，后续配置可继续应用。停机先取消监听连接上的 RPC，再停止等待已退役调用。旧出站客户端关闭时取消其尚未完成的调用。

关闭 `registry.listen` 时提供独立 Registry 的地址。Micro 拒绝指向本插件仍在监听的嵌入实例的外部地址，也包括等待旧 RPC 调用结束的嵌入实例。
