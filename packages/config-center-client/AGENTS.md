# @ainess/config-center-client 开发指引

公开接口、接入和验证见 [README.md](README.md)。

- `/protocol` 维护 `config.watch` 的请求、快照、增量、心跳与分帧契约。主入口公开 `watchConfig(key, options)` 和本地投影取值函数 `readConfigValue()`。Server 只依赖协议入口。
- `watchConfig` 每次激活持有一条配置 TCP 连接和一个订阅。地址可显式提供，省略时依赖 Cordis 的 `registryClient` 并在每次连接前发现 `config-center`。首份快照经应用校验后按 `key` 提供稳定的 `WatchedConfig<T>` 视图。业务插件声明配置依赖并负责生效、热切换和重启。
- 启动被取消、父插件重配、Registry 注入撤销或卸载时，释放相应激活期的等待和连接。收到有效增量或重订阅的快照时，先更新完整投影，再同步校验业务视图。校验失败保留上一份业务值，后续增量继续基于收到的投影计算。
- 运行时依赖 `@ainess/rpc`。发现使用 `@ainess/registry-client` 的类型与宿主注入，Cordis 由宿主提供。运行 `pnpm test`，覆盖跨帧协议、按路径取值、真实 TCP 装配、重订阅和清理。
