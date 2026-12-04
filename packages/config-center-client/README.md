# @ainess/config-center-client

通过 Cordis 注入一份由远端 Watch 驱动的只读配置视图。省略配置中心地址时，客户端使用 Micro 装配提供的 Registry 控制连接发现 `config-center`。 [Server 启动](../config-center-server/README.md)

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
  plugins: {
    micro: use(micro, {
      registry: { host: '127.0.0.1', port: 9900 },
      services: ['billing'],
      controllers: {
        directory: new URL('./rpc/', import.meta.url),
        inject: ['billingConfig'],
      },
    }),
    config: use(watchConfig('billingConfig', {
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
  },
  entries: {
    rpc: use({
      inject: [...microListener.inject, 'billingConfig'],
      async apply(ctx: Context) {
        await ctx.plugin(microListener, { port: ctx.billingConfig.initial.port }).await()
      },
    }),
  },
})
```

配置注入就绪后，业务插件用 `inject: ['billingConfig']` 声明依赖。还需要 Micro 调用能力时，一并声明 `micro`。Framework 等待插件就绪后再启动入口，来自同一视图的端口和限流值属于同一启动快照。 [可运行的跨包示例](../../skills/ainess/references/config-center-client.md#运行-micro-和配置中心)

## 公开接口

- `watchConfig<T>(serviceKey, options)` 返回 Cordis 插件。`serviceKey` 是校验后注入的服务名。选项包括必填的 `subscriptions`（每项为 `{ namespace, paths }`）和同步的 `parse(snapshot): T`。返回 Promise 会视为校验失败。`address` 可指定配置 Server 的 `{ host, port }`，省略时从 `ctx.registryClient` 选址。提供地址时在创建插件阶段校验，非法地址抛出 `TypeError`。
- `initialTimeoutMs` 默认 `5000`，覆盖建连、选址、首份配置等待和同步解析。客户端在首次解析前后检查各视图的单调时限。逾期时以 `DEADLINE_EXCEEDED` 拒绝该视图，同一 Watch 上的其余视图继续运行。`idleTimeoutMs` 默认 `30000`，覆盖每个 RPC 数据帧间的等待。两者都是 1 至 2147483647 的整数。`onError(error)` 可接管运行诊断，默认记录在 Cordis 日志中。诊断回调失败后，订阅继续运行。
- `WatchedConfig<T>` 提供固定的 `initial`、读取最新已校验候选的 `latest()`，以及 `onChange(listener)`。监听函数收到注册后的实际变更，参数是整个业务配置。同一个函数登记多次时，每次变更只通知一次。每次登记返回自己的取消函数，可重复调用。最后一份登记取消后，该函数停止接收后续变更。应用在异步启动后可以用 `latest()` 补齐启动中到达的更新，并自行管理异步热切换和局部重启的顺序。
- `readConfigValue(snapshot, namespace, path)` 在本地投影中按命名空间和路径段取值，也支持取已订阅父对象或数组内的子项。缺失返回 `undefined`，YAML 空值保留为 `null`。主入口还导出 `ConfigPath`、`ConfigSnapshot`、`ConfigSubscription`、`ConfigValue` 和 `WatchConfigOptions`。
- `@ainess/config-center-client/protocol` 从 [配置中心共享协议](../config-center-shared/README.md) 重导出 `configWatchMethod`、`configCenterServiceId`、`ConfigWatchRequest`、`ConfigMessage` 与对应版本和值类型，供 Server 或自定义端点复用。`encodeConfigWatchRequest()` 和 `decodeConfigWatchRequest()` 编解码单帧请求。`encodeConfigMessage()`、`configMessageFrames()` 和 `decodeConfigMessages()` 编解码带长度前缀的流式消息，单条消息限 8 MiB。路径比较、取值和文件映射校验也使用该入口的共享函数。

### 解析结果的快照

客户端持有自己的解析结果用于变更比较。普通对象、空原型记录和数组的数据属性递归复制并冻结。可枚举和非枚举数据属性都参与变更比较，读取时保留原有的可枚举性。空原型数组保留数组类型和原型。同一份由这些容器和基本值组成的快照可重复读取，返回同一个对象。

当解析结果包含 `Date`、`Map`、`Set`、`ArrayBuffer`、`SharedArrayBuffer`、标准类型化数组、`DataView` 或 Node.js `Buffer` 时，每次访问 `initial`、调用 `latest()` 或送达单个监听器都生成独立副本。副本保留这些类型、集合成员、二进制数据和快照内的引用关系。`Date` 按时间值比较，无效日期也能去重。支持类型的数据属性及集合成员之间改为共享或独立引用时会触发变更，包括视图是否共享同一个底层缓冲区。`Map`、`Set` 的迭代顺序也参与比较。修改副本中的可变数据不会影响比较、其他读者或后续通知。

标准二进制值的副本保留底层字节和当前视图范围。变更比较包括视图的偏移、长度和完整底层字节，因此视图范围外的字节变化也会触发通知。需要一同发布自定义元数据时，可以将它和二进制值放在同一个普通记录里。访问器保留原有求值行为。函数、自定义类实例（包括内置类型的子类）以及其他未列出的对象保留原引用。若需要隔离这些值持有的可变状态，可在 `parse` 中将它们转换为上述数据类型。

## 生命周期

同一根 Context 内，相同显式地址或同一 Registry 实例、相同规范化订阅和相同 `idleTimeoutMs` 的视图共用一条配置 TCP 连接和 Watch。准备请求时生成的已校验订阅用于本地投影，对应的字节用于匹配共享流和发送。订阅列表可包含多份配置。每个视图独立应用 `parse`、`initialTimeoutMs` 与 `onError`，其首份快照校验失败时拒绝该视图激活。连接为 `UNAVAILABLE`、超过时限、收到远端 `CANCELLED` 或遇到本地调用 ID 耗尽时，以带抖动的退避持续重连。启动中的视图仍受各自首份时限约束。Registry 模式每次重新选址，重订阅用新快照完整替换投影，包括补齐删除。

Watch 遇到永久错误时停止恢复，例如不兼容的 RPC HELLO、配置协议解析失败或远端 `INVALID_ARGUMENT`、`RESOURCE_EXHAUSTED`。尚未就绪的视图以原错误拒绝启动，已就绪的视图通过 `onError` 接收错误并保留最近有效值。同源的后续视图在这条共享订阅仍存在时以同一错误拒绝启动。

收到的增量作为一批更新原始投影，再由应用校验。校验失败保留最近成功的业务候选，以后的变更继续基于已收到的投影。实际正在运行的值、重启门槛和失败处理由消费插件记录。启动取消、Registry 注入撤销、插件卸载及应用停止释放相应视图。首份配置已经确定的独立错误仍由插件传播。最后一个视图离开时关闭 Watch 和连接。

`parse(snapshot)` 收到的 `configs` 和各命名空间的 `values` 按规范化订阅中的命名空间和路径顺序排列。缺失值省略，已删除的路径再次出现时回到对应的订阅位置。首次连接、增量更新和重新订阅遵循同一顺序。

直接在首份快照尚未到达时调用 Cordis 的 `Fiber.restart()`，Cordis 会先等待本次激活结束。等待首份快照的时限由 `initialTimeoutMs` 控制。

插件通过宿主的 Cordis 生命周期运行。传输依赖 `@ainess/rpc`，发现依赖 `@ainess/registry-client` 的注入。`/protocol` 入口可直接由独立 Node.js 服务使用。运行 `pnpm test` 验证协议、真实 TCP 分发、重连补齐和 Framework 装配。
