# @ainess/config-center-client 开发指引

公开接口、接入和验证见 [README.md](README.md)。

- 主入口公开 `watchConfig(key, options)` 和 `readConfigValue()`。`/protocol` 重导出 `@ainess/config-center-shared`。
- 同一根 Context 内，相同地址或同一 Registry 实例、相同规范化请求和空闲期限共享一条 TCP Watch。客户端准备请求时一次生成已校验的订阅和发送字节，共享流直接用订阅建立本地投影。每个 Fiber 持有独立配置视图、首份时限和诊断回调。快照和增量由传输先更新完整投影，各视图再同步校验，失败时保留各自的上一份业务值。业务插件负责配置生效。
- 解析结果由各视图持有并比较。普通记录和数组递归冻结，空原型数组保留数组类型。支持的可变内置值按读取者和监听器复制。数据属性（包括非枚举属性）、数据节点的共享关系、`Map` 和 `Set` 的迭代顺序、二进制视图的范围和完整底层字节参与比较。访问器和自定义实例的行为由解析器负责，支持范围见手册。
- 启动取消、父插件重配、Registry 注入撤销或卸载时释放相应视图。最后一个视图离开时关闭 Watch 并等待连接和退避清理。
- `@ainess/rpc` 托管 TCP 流并提供拨号地址校验和标识，`@ainess/runtime` 提供定时器范围校验、退避和启动取消，`@ainess/registry-client` 提供发现注入，Cordis 由宿主提供。运行 `pnpm test` 验证协议、连接复用、视图隔离和清理。
