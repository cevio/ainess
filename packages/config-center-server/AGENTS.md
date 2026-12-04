# @ainess/config-center-server 开发指引

公开接口、独立运行和验证见 [README.md](README.md)。

- `ConfigCenterServer.listen(options)` 在内存建立 YAML 快照，复用 `@ainess/micro` 的 `listenMicro()` 监听并登记 `config-center`。Server 持有 Registry 控制连接、目录监听任务和活跃 Watch 流。管理方修改 YAML，Server 按订阅路径主动推送。
- RPC 契约来自 `@ainess/config-center-shared`。每份文件的有效语义变更产生一个全局版本。每条流先取当前投影，再按文件版本发送命中的变量。同版本、同顺序的增量共享编码结果，每条流独立跟踪发送积压。失效订阅随流清理，发送积压超限触发重订阅。
- 使用 `yaml` 解析配置，用 `fast-json-patch` 找到发生变更的路径。解析与读取错误保留最后有效快照，按目录条目的精确文件名确认重命名和删除。默认目录由 Server 解析。
- `@ainess/runtime` 提供目录监听和心跳选项的定时器范围校验。启动在连接 Registry 前校验这三个本地时长选项。
- `@ainess/cli` 调用 Server 的公开启动和关闭方法。独立程序也可直接嵌入。运行 `pnpm test` 验证目录监听、按路径推送、Registry 登记、断线恢复和真实 Micro 装配。
