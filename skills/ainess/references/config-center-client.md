# @ainess/config-center-client

`watchConfig(key, { subscriptions, parse, address? })` 创建 Cordis 插件。省略地址时使用宿主的 `registryClient` 发现 `config-center`。一次 Watch 可以订阅多个 `{ namespace, paths }`。`parse(snapshot)` 用 `readConfigValue(snapshot, namespace, path)` 提取并同步校验值，之后通过 `key` 提供类型化视图。 [Client 手册](https://github.com/cevio/ainess/blob/main/packages/config-center-client/README.md)

消费插件用 `inject` 等待配置。`initial` 是这次启动的基准，`latest()` 读最新通过校验的候选，`onChange()` 注册后续更新。业务插件负责是否热更新或重启自己的资源。同一应用中同源、同订阅及同空闲期限的视图共用 Watch；共享流使用准备请求时已校验的订阅建立本地投影。最后一个视图退出时释放连接和重连等待。`/protocol` 向独立 Server 提供相同的 RPC 契约和编解码。

同一监听函数有多份登记时，每次变更只通知一次。每个 `onChange()` 返回自己的幂等取消函数。传输不可用、调用超时、对端取消或本地 RPC 调用 ID 耗尽时持续退避重连，`initialTimeoutMs` 约束首份配置的等待。不兼容的 RPC HELLO、配置协议错误或其他永久拒绝停止共享 Watch，等待中的视图以原错误拒绝启动，已有视图经 `onError` 收到错误并保留最近有效配置。

启动取消时会释放视图。首份配置已经确定的独立错误仍由插件传播。

客户端在每个视图首次解析前后检查 `initialTimeoutMs`。逾期视图按 `DEADLINE_EXCEEDED` 退出，剩余视图共用原 Watch。

`parse` 收到的快照沿用规范化订阅中的命名空间和路径顺序。删除的路径再次出现时恢复原有位置，重新订阅也采用同一顺序。

解析结果中的普通记录和数组递归复制并冻结。包含 `Date`、`Map`、`Set` 或标准二进制容器时，每次读取和每次监听回调都拿到独立副本。可枚举和非枚举数据属性、数据节点之间的共享关系、`Map` 和 `Set` 的迭代顺序、二进制视图的偏移、长度和完整底层字节参与变更比较。自定义实例、函数和访问器持有的可变状态由解析器负责。需要隔离时，在 `parse` 中先转换为支持的数据类型。 [快照契约](https://github.com/cevio/ainess/blob/main/packages/config-center-client/README.md#解析结果的快照)

## 运行 Micro 和配置中心

把随技能安装的 [示例目录](../samples/config-center/) 复制到项目目录。安装 `@ainess/cli`、`@ainess/framework`、`@ainess/micro`、`@ainess/rpc`、`@ainess/config-center-client` 和 `@deepseek-ai/cordis`。在示例目录中分别启动以下三个进程。

```sh
pnpm exec ainess registry --port 9900
pnpm exec ainess config-center --registry-port 9900 --directory ./configs
pnpm exec ainess start
```

应用订阅 `billing.config.yaml` 的端口和 `shared.config.yaml` 的限流值。Micro 监听绑定后登记为 `billing`，配置端口 `0` 由系统分配。执行下列调用应得到 `120`。修改 `shared.config.yaml` 的 `limits.qps` 后，重新调用即可看到通过订阅更新的值。用 `Ctrl+C` 关闭三个进程。

```sh
node --input-type=module -e "
import { defineApp, use } from '@ainess/framework'
import { micro } from '@ainess/micro'
const app = await defineApp({
  plugins: { micro: use(micro, { registry: { host: '127.0.0.1', port: 9900 } }) },
}).start()
try {
  console.log(new TextDecoder().decode(await app.ctx.micro.request('billing', 'billing.qps')))
} finally {
  await app.stop()
}
"
```
