# @ainess/cli

用 `ainess start` 启动配置应用，用 `ainess registry` 或 `ainess config-center` 运行内部基础服务。通过完整 CLI 运行时，把它声明为运行时依赖。需要应用启动命令时，可以使用共用启动逻辑的 `ainess-start`。 [CLI 手册](https://github.com/cevio/ainess/blob/main/packages/cli/README.md) · [应用启动命令](app-start.md)

## 启动和停止

在应用根目录保存配置示例中的 `ainess.config.mjs`。应用声明 `@ainess/cli` 和示例导入的 `@ainess/framework`、Cordis 及插件。配置文件默认导出框架应用定义，CLI 调用它的 `start({ signal })` 和返回实例的 `stop()`。 [应用配置示例](framework.md#声明应用)

```sh
pnpm exec ainess start --help
pnpm exec ainess start
```

另开终端请求 `http://127.0.0.1:3000/health` 应得到 `{"ok":true}`。按 `Ctrl+C` 后，CLI 等待框架排空监听器并清理根服务。用 `pnpm exec -- ainess start --config-file ./local.mjs --env-file .env` 指定配置和环境文件。CLI 先把环境文件载入 `process.env`，再导入配置模块。相对路径从工作目录解析，文件内的相对导入遵循 ESM 规则。

参数校验发生在加载配置之前，应用配置负责启动期限。应用就绪后收到停止信号或事件循环空闲时，CLI 保持进程存活直到 `stop()` 完成，再刷新标准输出和标准错误。命令参数、环境文件、配置加载或应用生命周期出错时，CLI 报告错误和非零退出状态。

## 启动注册中心

独立运行注册中心或配置中心时，项目可以只安装 `@ainess/cli`。

```sh
pnpm exec ainess registry --port 9900
```

`--port` 必填，接受 0–65535 的十进制整数，传入 `0` 时由系统分配端口。`--host` 默认是 `127.0.0.1`。跨机器部署时指定监听地址，例如 `--host 0.0.0.0`，并让客户端使用服务端可达的实际地址连接。执行 `pnpm exec ainess registry --help` 查看选项。

CLI 在绑定后打印实际地址，例如 `Registry listening on tcp://127.0.0.1:9900`。此时客户端可登记、查询并选择服务地址。端口冲突等绑定失败会以非零状态退出。收到 `SIGINT` 或 `SIGTERM` 时，CLI 取消启动或等待监听和客户端连接关闭。同一时间发生的独立错误仍会报告。 [客户端接入](registry-client.md)

## 启动配置中心

```sh
pnpm exec ainess config-center --registry-port 9900 --directory ./configs
```

`--registry-host` 默认 `127.0.0.1`。省略 `--directory` 时 Server 使用 `~/.registry/configs`。服务监听主机依次取 `--host`、`MICRO_HOST`、Micro 自动选择的本机 IPv4。省略 `--port` 或传入 `0` 时由系统分配端口。收到退出信号后由 Server 注销并关闭。 [Server 接入](config-center-server.md)
