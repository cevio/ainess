# @ainess/config-center-client

`watchConfig(key, { subscriptions, parse, address? })` 创建 Cordis 插件。省略地址时使用宿主的 `registryClient` 发现 `config-center`。一次 Watch 可以订阅多个 `{ namespace, paths }`。`parse(snapshot)` 用 `readConfigValue(snapshot, namespace, path)` 提取并同步校验值，之后通过 `key` 提供类型化视图。`initialTimeoutMs` 默认 5000 毫秒，`idleTimeoutMs` 默认 30000 毫秒。前者覆盖选址、建连和首份快照解析，后者覆盖数据帧之间的等待。固定参数由应用直接传给消费包的主入口。 [Client 手册](https://github.com/cevio/ainess/blob/main/packages/config-center-client/README.md)

服务自己声明配置时，在应用中装配 `use(configCenter(options))`，再在 `defineService(name, subscribeConfig({ subscriptions, parse, inject?, setup }))` 中声明订阅。`setup(ctx, { signal, config, onApplyConfig })` 在首份快照通过校验后执行。视图归服务 Fiber 所有，卸载时释放。客户端选项的 `address` 和超时适用于同一提供者下的服务。直连示例使用 `127.0.0.1:9910`，需要先按对应地址启动 Server。 [在服务中声明订阅](https://github.com/cevio/ainess/blob/main/packages/config-center-client/README.md#在服务中声明订阅) · [为直连客户端固定地址](config-center-server.md#为直连客户端固定地址)

需要切换服务资源时，在 `setup()` 中调用一次 `onApplyConfig({ current, applyConfig, dispose? })`，把用于启动资源的快照作为 `current`。启动成功后串行执行变更，在途期间只保留最新候选。用 `applyConfig(next, { current, signal, commit })` 完成业务切换。成功返回时提交配置，或在切换点调用 `commit()`，再排空旧资源。提交前失败保留旧值，提交后错误报告给 `onError` 并保留已生效值。停机等在途变更收尾，再运行 `dispose()`。 [Worker 池示例](https://github.com/cevio/ainess/blob/main/packages/config-center-client/README.md#串行应用配置变更)

消费插件用 `inject` 等待配置。`initial` 是这次启动的基准，`latest()` 读最新通过校验的候选，`onChange()` 注册后续更新。业务插件负责是否热更新或重启自己的资源。同一应用中同源、同订阅及同空闲期限的视图共用 Watch；共享流使用准备请求时已校验的订阅建立本地投影。最后一个视图退出时释放连接和重连等待。`/protocol` 向独立 Server 提供相同的 RPC 契约和编解码。

TypeORM 和 Redis 的 `/config-center` 入口用 `namespace` 和 `paths` 读取远端选项。消费包用 `readConfigOptions()` 读取单路径的选项对象，或以多路径的末段为字段名构造选项。应用可在 `use()` 的第二个参数补充或覆盖。本地值优先，普通对象按字段合并，数组整体替换，`undefined` 沿用远端值。`switchWithConfig()` 的 `resolveOptions` 将合并结果交给消费包校验。自定义适配器也可以由 `parse` 直接返回完整原生参数，类实例和回调保留引用。目标插件的 `inject` 必须为空，服务由候选 Fiber 持有至退役。被覆盖的远端字段不触发连接切换。候选在隔离作用域预连，就绪后切换注入，旧依赖清理完成后关闭旧连接。候选失败时继续使用原实例。 [TypeORM](typeorm.md) · [Redis](ioredis.md)

Micro、HTTP 和 WebSocket 从各自的 `/config-center` 子路径选择插件和监听器的远端参数，并支持同样的本地覆盖。HTTP 和 WebSocket 插件用 `switchWithConfig()` 准备并切换原生候选。Micro 和监听器用 `applyWithConfig()`，在各自的资源生命周期内串行应用配置。 [Micro](micro.md) · [HTTP](http.md) · [WebSocket](websocket.md)

`@ainess/rsc-client/config-center` 用 `applyWithConfig()` 更新站点私有的 `title` 和 `lang`。请求进入站点的页面登记时读取生效值，后续页面渲染沿用该快照。更新复用 Worker、路由和监听器。 [RSC 网站配置](rsc-client.md#配置中心)

同一监听函数有多份登记时，每次变更只通知一次。每个 `onChange()` 返回自己的幂等取消函数。传输不可用、调用超时、对端取消或本地 RPC 调用 ID 耗尽时持续退避重连，`initialTimeoutMs` 约束首份配置的等待。不兼容的 RPC HELLO、配置协议错误或其他永久拒绝停止共享 Watch，等待中的视图以原错误拒绝启动，已有视图经 `onError` 收到错误并保留最近有效配置。

启动取消时会释放视图。首份配置已经确定的独立错误仍由插件传播。

客户端在每个视图首次解析前后检查 `initialTimeoutMs`。逾期视图按 `DEADLINE_EXCEEDED` 退出，剩余视图共用原 Watch。

`parse` 收到的快照沿用规范化订阅中的命名空间和路径顺序。删除的路径再次出现时恢复原有位置，重新订阅也采用同一顺序。

解析结果中的普通记录和数组递归复制并冻结。包含 `Date`、`Map`、`Set` 或标准二进制容器时，每次读取和每次监听回调都拿到独立副本。可枚举和非枚举数据属性、数据节点之间的共享关系、`Map` 和 `Set` 的迭代顺序、二进制视图的偏移、长度和完整底层字节参与变更比较。自定义实例、函数和访问器持有的可变状态由解析器负责。需要隔离时，在 `parse` 中先转换为支持的数据类型。 [快照契约](https://github.com/cevio/ainess/blob/main/packages/config-center-client/README.md#解析结果的快照)

## 运行 Micro 和配置中心

随技能安装的示例从 `rpc.port` 读取启动期监听选项，运行时更新 `limits.qps`。无效限流值会报告错误，查询继续返回上次有效值。 [完整示例与验证命令](../samples/config-center/README.md)
