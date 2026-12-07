# @ainess/config-center-server

配置中心是登记为 `config-center` 的 Micro 服务，提供只读 `config.watch` RPC。文件由运行环境的管理方编辑。 [Server 手册](https://github.com/cevio/ainess/blob/main/packages/config-center-server/README.md)

先启动 Registry，再运行 `pnpm exec ainess config-center --registry-port 9900`。`--registry-host` 选择 Registry 主机，`--directory` 覆盖默认的 `~/.registry/configs`，`--host` 和 `--port` 分别覆盖服务默认监听地址。 [CLI 命令](cli.md#启动配置中心)

程序化宿主调用 `ConfigCenterServer.listen({ registry, directory?, host?, port?, signal? })`，从 `address` 读取实际绑定地址，退出时等待 `close()`。默认读取运行用户的 `~/.registry/configs`，端口由系统分配。Server 在连接 Registry 前准备配置目录路径并校验本地时长。文件事件合并 `debounceMs` 默认 75 毫秒，目录对账 `rescanIntervalMs` 默认 5000 毫秒，心跳 `heartbeatMs` 默认 10000 毫秒。就绪后由 Server 持续监听文件并管理 Registry 登记。启动信号可取消连接和登记，独立启动错误仍按原错误传播。 [Micro 监听地址规则](micro.md)

Server 扫描指定目录的直接子项。文件名使用 `<namespace>.config.yaml`，命名空间沿用文件名的大小写。单文件是 1 MiB 以内的 UTF-8 YAML 映射。无效 YAML 会保留最后有效快照。Server 按每条流订阅的文件和路径发送快照及增量，订阅父路径收到完整的变量新值。同一修订中相同的增量共用编码结果，各流独立计算队列积压。积压或单条增量超限时，受影响的流关闭并由客户端重新获取快照。 [完整运行示例](../samples/config-center/README.md)

## 为直连客户端固定地址

指定 `configCenter({ address })` 时，先启动 Registry，再用 Server 手册中的固定地址命令监听 `127.0.0.1:9910`。TypeORM 和 Redis 手册中的直连示例使用这个地址。通过 Registry 发现时可使用动态地址和端口。 [固定地址启动命令](https://github.com/cevio/ainess/blob/main/packages/config-center-server/README.md#为直连客户端固定地址)
