# @ainess/config-center-server

配置中心是登记为 `config-center` 的 Micro 服务，提供只读 `config.watch` RPC。文件由运行环境的管理方编辑。 [Server 手册](https://github.com/cevio/ainess/blob/main/packages/config-center-server/README.md)

先启动 Registry，再运行 `pnpm exec ainess config-center --registry-port 9900`。`--registry-host` 选择 Registry 主机，`--directory` 覆盖默认的 `~/.registry/configs`，`--host` 和 `--port` 分别覆盖服务默认监听地址。 [CLI 命令](cli.md#启动配置中心)

程序化宿主调用 `ConfigCenterServer.listen({ registry, directory?, host?, port?, signal? })`，从 `address` 读取实际绑定地址，退出时等待 `close()`。Server 在连接 Registry 前校验本地定时选项并解析配置目录，随后负责目录初次读取、监听、登记、注销及关闭连接。`signal` 可取消启动，取消时关闭 Server 拥有的 Registry 连接并移除该次登记，取消错误保留信号原因，独立的启动错误继续传播。配置文件名使用 `<namespace>.config.yaml`，命名空间沿用实际文件名的大小写。 [Micro 监听地址规则](micro.md)

无效 YAML 会保留最后有效快照。建议在同目录写临时文件后原子重命名。Server 按每条流订阅的文件和路径发送快照及增量，订阅父路径收到完整的变量新值。同一修订中相同的增量共用编码结果，各流独立计算队列积压。积压或单条增量超限时，受影响的流关闭并由客户端重新获取快照。 [运行示例](config-center-client.md#运行-micro-和配置中心)
