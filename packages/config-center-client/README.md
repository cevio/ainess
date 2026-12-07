# @ainess/config-center-client

通过 Cordis 注入一份由远端 Watch 驱动的只读配置视图。省略配置中心地址时，客户端使用 Micro 装配提供的 Registry 控制连接发现 `config-center`。 [Server 启动](../config-center-server/README.md)

客户端从配置中心获取业务值，连接选项、订阅路径、校验和应用策略由调用方在代码中提供。客户端在消费 Fiber 中打开网络 Watch，YAML 文件的扫描与加载由配置中心 Server 管理。 [文件与推送](../config-center-server/README.md#文件与推送)

## 使用固定参数

固定参数由应用传给消费包的主入口。自有服务也可直接使用代码中的参数，例如在 Framework 的 `plugins` 中添加以下服务定义。调用方在应用就绪后用 `running.ctx.auditPolicy.shouldRecord()` 读取值。

```js
import { defineApp, defineService } from '@ainess/framework'

export default defineApp({
  services: false,
  plugins: [defineService('auditPolicy', {
    setup() {
      return { shouldRecord: () => true }
    },
  })],
})
```

固定数据库或 Redis 连接参数由相应的提供者管理。 [TypeORM 两种装配方式](../typeorm/README.md#快速开始) · [Redis 两种装配方式](../ioredis/README.md#快速开始)

## 在服务中声明订阅

在应用的 `plugins` 里通过 `use(configCenter(options))` 安装一个提供者。直连示例需要先把配置中心启动到 `127.0.0.1:9910`。省略 `address` 时，提供者通过宿主的 `registryClient` 发现服务，Server 可以使用动态地址和端口。 [以固定地址启动配置中心](../config-center-server/README.md#为直连客户端固定地址)

```js
import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'

export default defineApp({
  plugins: [use(configCenter({ address: { host: '127.0.0.1', port: 9910 } }))],
})
```

在配置中心的文件目录保存 `audit.config.yaml`。这个文件由 Server 读取。客户端收到以 `audit` 为命名空间的投影。 [文件规则](../config-center-server/README.md#文件与推送)

```yaml
enabled: true
```

将以下定义保存为应用的 `src/services/audit-policy.service.mjs`。

```js
import { readConfigValue, subscribeConfig } from '@ainess/config-center-client'
import { defineService } from '@ainess/framework'

export default defineService('auditPolicy', subscribeConfig({
  subscriptions: [{ namespace: 'audit', paths: [['enabled']] }],
  parse(snapshot) {
    const enabled = readConfigValue(snapshot, 'audit', ['enabled'])
    if (typeof enabled !== 'boolean') throw new TypeError('audit.enabled must be a boolean')
    return { enabled }
  },
  setup(_ctx, { config }) {
    return { shouldRecord: () => config.latest().enabled }
  },
}))
```

启动后通过 `running.ctx.auditPolicy.shouldRecord()` 或 Cordis 注入调用。`subscribeConfig()` 接收 `subscriptions`、同步 `parse`、可选的业务 `inject` 及 `setup(ctx, { signal, config, onApplyConfig })`，生成 `defineService()` 所需的 `{ inject, setup }`。TypeScript 从 `parse()` 推导配置类型。适配器在同一服务 Fiber 中等待注入与首份有效配置，然后调用 `setup()`。配置更新进入同一视图，由服务决定是否登记变更处理。启动取消或服务卸载会释放该视图。 [目录装配与停机](../framework/README.md#按目录装配服务) · [可运行的 Registry 和 Micro 示例](../../skills/ainess/samples/config-center/README.md)

### 串行应用配置变更

服务需要切换在用资源时，在 `setup()` 内调用一次 `onApplyConfig({ current, applyConfig, dispose? })`。`current` 是用于启动资源的配置快照。`setup()` 成功后适配器开始处理候选，并补齐启动期间到达的最新配置。每次执行 `applyConfig(next, { current, signal, commit })` 时，`current` 是已生效快照，`next` 是通过 `parse()` 校验的候选。一轮处理结束后继续处理等待中的最新候选。

回调成功返回时自动提交 `next`。也可以在本次回调内的资源切换点调用 `commit()`，方便随后排空旧资源。提交前失败时保留当前配置。调用 `commit()` 后清理失败时保留已提交配置。回调错误通过 `configCenter({ onError })` 或默认日志报告，调度继续等待或处理后续候选。`config.latest()` 始终表示最新通过校验的候选。

服务退出 ACTIVE 时，适配器停止接收候选，并通过回调收到的 `signal` 取消在途操作。消费方排空后，适配器丢弃等待中的候选，等待回调收尾并调用一次 `dispose()`。启动失败或取消时，已登记的 `dispose()` 也会执行。需要等待变更结束后才能关闭的业务资源应在 `dispose()` 中释放。

例如应用已通过 Cordis 提供 `workerPools`。其 `open()` 返回就绪的新池，启动失败时清理这次创建的资源。配置中心的 `jobs.config.yaml` 可以从 `workers: 4` 开始。

```ts
import { readConfigValue, subscribeConfig } from '@ainess/config-center-client'
import { defineService } from '@ainess/framework'

interface WorkerPool {
  run(job: string): Promise<string>
  drainAndClose(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly workerPools: {
      open(size: number, options: { signal: AbortSignal }): Promise<WorkerPool>
    }
  }
}

export default defineService('jobs', subscribeConfig({
  inject: ['workerPools'],
  subscriptions: [{ namespace: 'jobs', paths: [['workers']] }],
  parse(snapshot) {
    const workers = readConfigValue(snapshot, 'jobs', ['workers'])
    if (typeof workers !== 'number' || !Number.isSafeInteger(workers) || workers < 1) {
      throw new TypeError('jobs.workers must be a positive integer')
    }
    return { workers }
  },
  async setup({ workerPools }, { config, signal, onApplyConfig }) {
    const initial = config.initial
    let pool: WorkerPool | undefined

    onApplyConfig({
      current: initial,
      async applyConfig(next, { current, signal, commit }) {
        if (next.workers === current.workers) return

        const replacement = await workerPools.open(next.workers, { signal })
        if (signal.aborted) {
          await replacement.drainAndClose()
          signal.throwIfAborted()
        }

        const retired = pool!
        pool = replacement
        commit()
        await retired.drainAndClose()
      },
      dispose: () => pool?.drainAndClose(),
    })

    pool = await workerPools.open(initial.workers, { signal })
    signal.throwIfAborted()
    return { run: (job: string) => pool!.run(job) }
  },
}))
```

新池就绪后，`run()` 改用新池，旧池排完已接收的任务后关闭。准备新池失败时，旧池继续处理任务。

## 接入 Micro

把 `watchConfig()` 放在 `defineApp()` 的 `plugins`。以下例子同时订阅 `billing.config.yaml` 的 `rpc.port` 和 `shared.config.yaml` 的 `limits.qps`。两份变量都通过同一条流到达。

```ts
import type { Context } from '@deepseek-ai/cordis'
import { defineApp, use } from '@ainess/framework'
import { micro, microListener } from '@ainess/micro'
import { readConfigValue, watchConfig, type WatchedConfig } from '@ainess/config-center-client'

type BillingConfig = { port: number; qps: number }

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly billingConfig: WatchedConfig<BillingConfig>
  }
}

export default defineApp({
  startupTimeoutMs: 10_000,
  plugins: [
    use(micro, {
      registry: { host: '127.0.0.1', port: 9900 },
      services: ['billing'],
      controllers: {
        directory: new URL('./rpc/', import.meta.url),
        inject: ['billingConfig'],
      },
    }),
    use(watchConfig('billingConfig', {
      subscriptions: [
        { namespace: 'billing', paths: [['rpc', 'port']] },
        { namespace: 'shared', paths: [['limits', 'qps']] },
      ],
      parse(snapshot): BillingConfig {
        const port = readConfigValue(snapshot, 'billing', ['rpc', 'port'])
        const qps = readConfigValue(snapshot, 'shared', ['limits', 'qps'])
        if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535
          || typeof qps !== 'number' || qps < 1) {
          throw new TypeError('Invalid billing port or rate limit')
        }
        return { port, qps }
      },
    })),
  ],
  entries: [
    use({
      inject: [...microListener.inject, 'billingConfig'],
      async apply(ctx: Context) {
        await ctx.plugin(microListener, { port: ctx.billingConfig.initial.port }).await()
      },
    }),
  ],
})
```

配置注入就绪后，业务插件用 `inject: ['billingConfig']` 声明依赖。还需要 Micro 调用能力时，一并声明 `micro`。Framework 等待插件就绪后再启动入口，来自同一视图的端口和限流值属于同一启动快照。 [可运行的跨包示例](../../skills/ainess/samples/config-center/README.md)

## 公开接口

- `readConfigOptions(snapshot, { namespace, paths })` 返回只读的配置值记录。用一条路径取完整的选项对象，用多条路径按末段名称取各字段。单对象缺失、选中非对象或字段名重复时抛出 `TypeError`。多路径中缺失的字段省略，由消费包校验。
- `switchWithConfig(plugin, { serviceKey, subscriptions, parse, validateUpdate?, preparePublish?, beginDrain?, waitForDrain? })` 返回依赖 `configCenter` 的 Cordis 插件，通过 `serviceKey` 发布目标服务。它适用于允许同时运行两份实例的单服务提供者。候选插件的 `inject` 必须为空，服务绑定由候选 Fiber 持有至退役。切换器在独立 Cordis 作用域启动候选，等待就绪后发布该实例。可用同步或异步的 `validateUpdate(next)` 拒绝在线更新，校验成功后才创建候选。候选启动失败只释放候选并报告错误。切换时先撤下旧注册并立即发布新注册，旧消费者继续使用旧绑定完成清理，再由 Cordis 重新激活并注入新实例。包可通过同步的 `beginDrain(value)` 在切换或停机时通知正在退出的实例停止接收新工作。通知失败会报告，依赖清理继续。旧实例在依赖清理完成后关闭。停机取消候选并等待已开始的清理。 [TypeORM 接入](../typeorm/README.md) · [Redis 接入](../ioredis/README.md)
- 直接传 `parse(snapshot)` 时，解析器返回目标插件的完整参数。每个候选收到独立可修改的普通对象和数组，应用提供的类实例和回调保留引用。
- `switchWithConfig()` 也接受 `resolveOptions(options)`。此时 `parse(snapshot)` 返回远端选项对象，安装返回的插件时可传入原生选项的子集。合并时，本地定义了值的字段优先，`undefined` 沿用远端值，普通对象按字段递归合并，数组整体替换。被覆盖的远端字段不参与变更比较。应用候选时先复制保留的远端数据，再合入本地值，通过 `resolveOptions` 校验并返回原生选项。本地类、实例和函数的引用可直接传给提供者。
- 候选就绪后，`switchWithConfig()` 可以同步调用 `preparePublish(value, signal)` 完成发布前的最后检查。`preparePublish` 和 `beginDrain` 均同步返回 `undefined`。异步返回值会按该回调失败处理。准备失败时保留当前实例，排空通知失败时继续回收退役实例。旧消费者清理完成后，`waitForDrain(value, signal)` 可以继续等待适配器持有的在途工作再释放旧实例。此回调应响应停机信号。回调失败会报告错误，旧实例仍会释放，已提交的配置继续生效。
- `applyWithConfig({ name, inject?, subscriptions, parse, resolveOptions, setup })` 返回接收可选本地选项的 Cordis 插件，适用于由消费包自己管理入口和资源切换的服务。它使用同样的合并和比较规则。`setup(ctx, { initial, signal, onApplyConfig })` 收到首份已解析选项和启动信号。用 `onApplyConfig({ applyConfig, dispose? })` 登记变更策略，客户端把解析后的 `next` 和 `current` 交给回调，串行应用并合并等待中的候选。切换成功时可用 `commit()` 先提交再清理旧资源，清理失败继续报告。停机取消在途变更并等待回调和 `dispose()`。 [Micro](../micro/README.md) · [HTTP](../http/README.md) · [WebSocket](../websocket/README.md)
- `configCenter(options?)` 返回提供 `ctx.configCenter` 的 Cordis 插件。`ConfigCenterOptions` 包含可选的 `address`、`initialTimeoutMs`、`idleTimeoutMs` 和 `onError`，语义与 `watchConfig()` 的同名字段一致。插件激活时绑定直连地址或 `registryClient`，各视图在消费服务激活时打开 Watch。`ConfigCenter` 描述供订阅和适配器使用的注入能力，应用通过本包的公开工厂创建视图。
- `subscribeConfig(options)` 将服务的订阅声明转成 `{ inject, setup }`。`SubscribeConfigOptions<T, Api, Inject>` 从业务 `inject` 推导 `ctx`，从 `parse` 推导 `config` 和 `onApplyConfig` 参数。Watch 由调用 `setup` 的 Fiber 持有。启动等待和业务初始化共用 `setup` 收到的 `signal`。变更回调的 `signal` 用于取消当前服务的在途变更。 [变更处理示例](#串行应用配置变更)
- `SubscriptionSetup<T>` 是 `subscribeConfig()` 传给业务 `setup()` 的选项类型。`ConfigApplication<T>` 描述 `onApplyConfig()` 的登记参数，包括 `current`、`applyConfig` 和可选的 `dispose`。
- `ApplyWithConfigOptions<T>` 描述自主管理资源的适配器配置。`AppliedOptions<T>` 描述其 `setup()` 收到的首份有效选项、启动信号和变更登记函数。`T` 是合并校验后的选项类型。
- `watchConfig<T>(serviceKey, options)` 返回 Cordis 插件。`serviceKey` 是校验后注入的服务名。选项包括必填的 `subscriptions`（每项为 `{ namespace, paths }`）和同步的 `parse(snapshot): T`。返回 Promise 会视为校验失败。`address` 可指定配置 Server 的 `{ host, port }`，省略时从 `ctx.registryClient` 选址。提供地址时在创建插件阶段校验，非法地址抛出 `TypeError`。
- `initialTimeoutMs` 默认 `5000`，覆盖建连、选址、首份配置等待和同步解析。客户端在首次解析前后检查各视图的单调时限。逾期时以 `DEADLINE_EXCEEDED` 拒绝该视图，同一 Watch 上的其余视图继续运行。`idleTimeoutMs` 默认 `30000`，覆盖每个 RPC 数据帧间的等待。两者都是 1 至 2147483647 的整数。`onError(error)` 可接管运行诊断，默认记录在 Cordis 日志中。诊断回调失败后，订阅继续运行。
- `WatchedConfig<T>` 提供固定的 `initial`、读取最新已校验候选的 `latest()`，以及 `onChange(listener)`。监听函数收到注册后的实际变更，参数是整个业务配置。同一个函数登记多次时，每次变更只通知一次。每次登记返回自己的取消函数，可重复调用。最后一份登记取消后，该函数停止接收后续变更。直接使用 `onChange()` 时，由调用方补齐异步启动期间的更新并管理变更顺序。
- `readConfigValue(snapshot, namespace, path)` 在本地投影中按命名空间和路径段取值，也支持取已订阅父对象或数组内的子项。缺失返回 `undefined`，YAML 空值保留为 `null`。`ConfigPath` 是从根到叶的只读路径段列表，`ConfigSubscription` 将一组路径关联到指定命名空间。`ConfigSnapshot` 包含当前版本和配置投影，`ConfigValue` 描述 YAML 支持的数据值。`WatchConfigOptions<T>` 描述按服务名装配一份快照的订阅选项。两种读取函数可直接用于已有快照，运行时无需加载 Cordis。 [共享类型的字段和协议](../config-center-shared/README.md)
- `@ainess/config-center-client/protocol` 从 [配置中心共享协议](../config-center-shared/README.md) 重导出 `configWatchMethod`、`configCenterServiceId`、`ConfigWatchRequest`、`ConfigMessage` 与对应版本和值类型，供 Server 或自定义端点复用。`encodeConfigWatchRequest()` 和 `decodeConfigWatchRequest()` 编解码单帧请求。`encodeConfigMessage()`、`configMessageFrames()` 和 `decodeConfigMessages()` 编解码带长度前缀的流式消息，单条消息限 8 MiB。路径比较、取值和文件映射校验也使用该入口的共享函数。

### 解析结果的快照

客户端持有自己的解析结果用于变更比较。普通对象、空原型记录和数组的数据属性递归复制并冻结。可枚举和非枚举数据属性都参与变更比较，读取时保留原有的可枚举性。空原型数组保留数组类型和原型。同一份由这些容器和基本值组成的快照可重复读取，返回同一个对象。

当解析结果包含 `Date`、`Map`、`Set`、`ArrayBuffer`、`SharedArrayBuffer`、标准类型化数组、`DataView` 或 Node.js `Buffer` 时，每次访问 `initial`、调用 `latest()` 或送达单个监听器都生成独立副本。副本保留这些类型、集合成员、二进制数据和快照内的引用关系。`Date` 按时间值比较，无效日期也能去重。支持类型的数据属性及集合成员之间改为共享或独立引用时会触发变更，包括视图是否共享同一个底层缓冲区。`Map`、`Set` 的迭代顺序也参与比较。修改副本中的可变数据不会影响比较、其他读者或后续通知。

标准二进制值的副本保留底层字节和当前视图范围。变更比较包括视图的偏移、长度和完整底层字节，因此视图范围外的字节变化也会触发通知。需要一同发布自定义元数据时，可以将它和二进制值放在同一个普通记录里。访问器保留原有求值行为。函数、自定义类实例（包括内置类型的子类）以及其他未列出的对象保留原引用。若需要隔离这些值持有的可变状态，可在 `parse` 中将它们转换为上述数据类型。

## 生命周期

同一根 Context 内，相同显式地址或同一 Registry 实例、相同规范化订阅和相同 `idleTimeoutMs` 的视图共用一条配置 TCP 连接和 Watch。准备请求时生成的已校验订阅用于本地投影，对应的字节用于匹配共享流和发送。订阅列表可包含多份配置。每个视图独立应用 `parse`、`initialTimeoutMs` 与 `onError`，其首份快照校验失败时拒绝该视图激活。连接为 `UNAVAILABLE`、超过时限、收到远端 `CANCELLED` 或遇到本地调用 ID 耗尽时，以带抖动的退避持续重连。启动中的视图仍受各自首份时限约束。Registry 模式每次重新选址，重订阅用新快照完整替换投影，包括补齐删除。

Watch 遇到永久错误时停止恢复，例如不兼容的 RPC HELLO、配置协议解析失败或远端 `INVALID_ARGUMENT`、`RESOURCE_EXHAUSTED`。尚未就绪的视图以原错误拒绝启动，已就绪的视图通过 `onError` 接收错误并保留最近有效值。同源的后续视图在这条共享订阅仍存在时以同一错误拒绝启动。

收到的增量作为一批更新原始投影，再由应用校验。校验失败保留最近成功的业务候选，以后的变更继续基于已收到的投影。登记 `onApplyConfig()` 后，由适配器记录已提交值，业务决定何时切换资源。启动取消、Registry 注入撤销、插件卸载及应用停止释放相应视图。首份配置已经确定的独立错误仍由插件传播。最后一个视图离开时关闭 Watch 和连接。

`parse(snapshot)` 收到的 `configs` 和各命名空间的 `values` 按规范化订阅中的命名空间和路径顺序排列。缺失值省略，已删除的路径再次出现时回到对应的订阅位置。首次连接、增量更新和重新订阅遵循同一顺序。

直接在首份快照尚未到达时调用 Cordis 的 `Fiber.restart()`，Cordis 会先等待本次激活结束。等待首份快照的时限由 `initialTimeoutMs` 控制。

插件通过宿主的 Cordis 生命周期运行。传输依赖 `@ainess/rpc`，发现依赖 `@ainess/registry-client` 的注入。`/protocol` 入口可直接由独立 Node.js 服务使用。运行 `pnpm test` 验证协议、真实 TCP 分发、重连补齐、配置变更调度和 Framework 装配。
