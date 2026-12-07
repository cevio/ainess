# @ainess/config-center-client 开发指引

公开接口、接入和验证见 [README.md](README.md)。

- 主入口公开 `watchConfig(key, options)`、`configCenter(options?)`、`subscribeConfig(options)`、`readConfigValue()`、`readConfigOptions()`、`switchWithConfig()` 和 `applyWithConfig()`。`/protocol` 重导出 `@ainess/config-center-shared`。
- `configCenter()` 发布 `ctx.configCenter` 获取 Watch 的能力，通过显式地址或 Cordis 的 `registryClient` 发现。`subscribeConfig()` 准备请求并生成 `defineService()` 的 `inject` 与 `setup` 选项。业务 `setup` 在首份视图就绪后运行，接收从 `parse` 推导的 `WatchedConfig`、初始化 `signal` 和 `onApplyConfig`。
- `onApplyConfig({ current, applyConfig, dispose? })` 在 `setup` 中可登记一次。成功启动后补齐最新候选，按服务串行执行 `applyConfig`，只保留一个等待中的最新候选。成功返回时隐式提交，或由业务在切换点通过 `commit()` 提前提交。回调错误通过既有诊断报告，已提交快照用作下次回调的 `current`。服务退出 ACTIVE 时停止接收并取消在途回调。消费方排空后，Fiber 效果丢弃候选、等待在途回调及 `dispose()`。登记后的启动回滚同样执行 `dispose()`。
- `watchConfig()` 和 `subscribeConfig()` 共用首份等待、传输复用和清理。启动信号只在等待首份快照期间接入 Watch，视图生命周期由所有者的 `ctx.effect()` 持有。`subscribeConfig()` 同样支持只暴露 `effect`、`logger` 和注入值的结构化宿主，变更调度在宿主效果卸载时取消。
- `readConfigOptions(snapshot, location)` 用单条路径读取选项对象，或用多条路径的末段命名选项字段。缺失的单对象和重复字段报错，缺失的选中字段留给消费包校验。
- `switchWithConfig(plugin, { serviceKey, subscriptions, parse, validateUpdate?, preparePublish?, beginDrain?, waitForDrain? })` 在隔离作用域激活候选 Fiber，公开注册持有已就绪的值。候选插件由切换器持有至退役，必须在所属 Fiber 内保持服务绑定，并在构造适配器时检查其 `inject` 为空。`validateUpdate` 可同步或异步校验更新，成功后才准备候选。候选就绪后同步调用 `preparePublish(value, signal)`，失败时关闭候选并保留当前值。成功时在同一同步步骤撤下旧注册、发布新注册并提交配置。同步 `beginDrain` 通知旧实例，通知失败会报告，依赖清理继续。旧消费者清理后可用 `waitForDrain(value, signal)` 等待依赖以外的在途工作，之后卸载旧 Fiber。所属 Fiber 退出 ACTIVE 时取消候选和在途的排空等待，依靠 Cordis 在依赖清理后释放活动连接。
- `parse` 直接返回完整插件参数时，候选独立拥有可修改的普通对象和数组，应用提供的类实例和回调保持引用。提供 `resolveOptions` 时，`switchWithConfig()` 以插件安装参数接收可选的原生选项子集。`parse` 读取远端选项记录，每次激活独立排除本地已定义的字段后比较远端快照。候选只复制远端数据，再合并本地参数，由消费包校验完整选项。普通对象按字段合并，数组整体替换，`undefined` 从远端回退。本地原生类和回调保持引用。
- `preparePublish` 和 `beginDrain` 同步返回 `undefined`。JavaScript 调用方返回的 Promise 或 thenable 会被接收并按回调失败报告，继续执行相应的资源清理。
- `applyWithConfig()` 复用 `switchWithConfig()` 的本地合并规则和 `onApplyConfig()` 的调度。返回的 Cordis 插件等待 `configCenter` 和适配器自己的 `inject`。适配器的 `setup` 收到合并校验后的首份选项，并拥有资源发布、原地变更和旧资源清理。`commit()` 同步更新生效选项，回调在提交后失败时仍向下一次变更提供新选项作为 `current`。作用域停用后取消更新，等待在途回调和 `dispose()`。
- 同一根 Context 内，相同地址或同一 Registry 实例、相同规范化请求和空闲期限共享一条 TCP Watch。客户端准备请求时一次生成已校验的订阅和发送字节，共享流直接用订阅建立本地投影。每个 Fiber 持有独立配置视图、首份时限和诊断回调。快照和增量由传输先更新完整投影，各视图再同步校验，失败时保留各自的上一份业务值。业务插件负责配置生效。
- 初始快照、增量更新及重新订阅统一按规范化订阅的命名空间与路径顺序投影。缺失路径省略，再次出现时恢复订阅位置。
- 解析结果由各视图持有并比较。普通记录和数组递归冻结，空原型数组保留数组类型。支持的可变内置值按读取者和监听器复制。数据属性（包括非枚举属性）、数据节点的共享关系、`Map` 和 `Set` 的迭代顺序、二进制视图的范围和完整底层字节参与比较。访问器和自定义实例的行为由解析器负责，支持范围见手册。
- 传输不可用、调用超时、对端取消或本地 RPC 调用 ID 耗尽持续退避重连，首份配置受各视图启动时限约束。不兼容的 RPC HELLO、配置协议错误或其他永久拒绝终止共享流，向等待视图传播原错误并通知已就绪视图。已就绪视图保留最后有效值。
- 首次解析前后检查该视图的单调截止时间，包括共享流同步回放缓存快照的情况。过期时释放该视图的订阅，其余观察者继续使用共享流。
- 每个 `onChange()` 登记有独立的幂等取消函数。同一监听函数每次变更只通知一次，最后一份登记取消后停止通知。视图退出时清空登记。
- 启动取消、父插件重配、Registry 注入撤销或卸载时释放相应视图。同一期间首份配置已经确定的独立错误仍由插件传播。最后一个视图离开时关闭 Watch 并等待连接和退避清理。
- `@ainess/rpc` 托管 TCP 流并提供拨号地址准备和标识，`@ainess/runtime` 提供定时器范围校验、退避和启动取消，`@ainess/registry-client` 提供发现注入，Cordis 由宿主提供。运行 `pnpm test` 验证协议、连接复用、视图隔离和清理。
