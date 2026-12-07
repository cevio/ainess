# @ainess/cli

提供 `ainess` 命令。CLI 用 Commander 解析参数，通过对应包的公开接口启停应用、注册中心和配置中心。将 CLI 安装在运行命令的工作区包或独立项目中。生产环境通过 `ainess` 启动时，将 CLI 声明为运行时依赖。只需要应用启动命令时，可以安装 [@ainess/app-start](../app-start/README.md)。`ainess start` 和 `ainess-start` 共用启动与停机逻辑。

## 快速开始

应用自行声明配置使用的 Framework 和插件依赖。下面的示例安装 `@ainess/cli`、`@ainess/framework`、`@deepseek-ai/cordis` 和 `@ainess/http`。将框架手册中的 HTTP 配置保存为应用根目录的 `ainess.config.mjs`。用下面的命令启动，访问 `http://127.0.0.1:3000/health` 应得到 `{"ok":true}`。用 `Ctrl+C` 停止应用。 [示例配置](../framework/README.md#快速开始)

```sh
pnpm exec ainess start
```

固定参数应用和配置中心应用都通过 `ainess start` 启动。固定参数和 YAML 订阅均在应用的 `defineApp()` 配置中装配。使用 YAML 时，可用本包的 `registry` 和 `config-center` 子命令先启动服务。 [固定参数示例](../framework/README.md#快速开始) · [配置中心客户端](../config-center-client/README.md)

## 命令

| 命令 | 行为 |
| --- | --- |
| `ainess --help` | 查看可用命令。 |
| `ainess start --help` 或 `ainess help start` | 查看启动选项和默认值。 |
| `ainess start [--config-file <file>] [--env-file <file>]` | 启动配置文件声明的应用，默认读取工作目录的 `ainess.config.mjs`。可在导入配置前加载环境文件。 |
| `ainess registry --help` 或 `ainess help registry` | 查看注册中心的启动选项。 |
| `ainess registry --port <port> [--host <host>]` | 在前台运行独立的 TCP 微服务注册中心。 |
| `ainess config-center --help` | 查看配置中心的启动选项。 |
| `ainess config-center --registry-port <port> [--registry-host <host>] [--host <host>] [--port <port>] [--directory <path>]` | 在前台运行 YAML 配置中心，启动后登记到 Registry。 |

`--config-file` 接受工作目录相对路径或绝对路径，例如 `--config-file ./dist/ainess.config.js`。文件以 ESM 加载，默认导出 `defineApp()` 的结果。文件内的相对导入按 Node.js ESM 规则解析。文件名以 `-` 开头时，用 `--config-file=--local.mjs` 或 `--config-file ./--local.mjs` 显式传入路径。

命令行发布入口是 `bin.ainess`。自建命令需要复用应用加载及进程生命周期时，使用公开的 `@ainess/app-start/command`。应用的服务和 Controller 文件由应用装配的 Loader 发现。配置中心命令加载的 `*.config.yaml` 文件由服务端解析，文件格式和推送边界见对应手册。 [命令装配 API](../app-start/README.md#命令入口和装配) · [YAML 文件契约](../config-center-server/README.md#文件与推送)

`--env-file` 也接受工作目录相对路径或绝对路径。传入后，CLI 在导入应用配置前调用 `process.loadEnvFile()`，把变量载入当前进程的 `process.env`。进程中已有的环境变量优先。指定文件无法读取时，CLI 报错并以非零状态退出。 [Node.js 环境文件接口](https://nodejs.org/api/process.html#processloadenvfilepath)

```sh
pnpm exec -- ainess start --config-file ./dist/ainess.config.js --env-file .env
```

`pnpm exec` 后的 `--` 将应用参数交给已安装的 `ainess` 命令。

## 启动注册中心

安装 `@ainess/cli` 后，可在没有应用配置的目录中运行。注册中心和配置中心命令都可以在仅安装 CLI 的独立项目中使用。

```sh
pnpm exec ainess registry --port 9900
```

`--port` 必填，接受 0–65535 的十进制整数。传入 `0` 时由系统分配端口。`--host` 默认是 `127.0.0.1`。跨机器部署时，可用 `--host 0.0.0.0` 监听所有 IPv4 接口，客户端使用服务器实际可达的地址连接。

监听就绪后，CLI 在标准输出打印实际地址，例如 `Registry listening on tcp://127.0.0.1:9900`。此时可用 `RegistryClient.connect({ host: '127.0.0.1', port: 9900 })` 连接并登记、发现服务。 [客户端示例](../registry-client/README.md#快速开始)

端口冲突等绑定错误写入标准错误，并以非零状态退出。收到 `SIGINT` 或 `SIGTERM` 时，CLI 取消尚未完成的绑定，或等待已就绪的监听器和客户端连接关闭。与退出信号同时发生的独立错误仍会报告。内存登记随进程结束而释放。 [注册中心接口](../registry-server/README.md#公开接口)

## 启动配置中心

Registry 就绪后运行以下命令。`--registry-host` 默认 `127.0.0.1`，必填的 `--registry-port` 是 Registry 的实际监听端口，取值为 1–65535。CLI 把目录与监听选项交给 Server 包，省略 `--directory` 时读取 `~/.registry/configs`。

```sh
pnpm exec ainess config-center --registry-port 9900 --directory ./configs
```

配置中心的监听主机依次取 `--host`、`MICRO_HOST`、Micro 自动选择的本机 IPv4。省略 `--port` 或传入 `0` 时由系统分配端口。命令在登记成功后打印实际监听地址，收到 `SIGINT` 或 `SIGTERM` 时等待服务注销并关闭。 [Server 接口与目录规则](../config-center-server/README.md)

## 等待、失败与退出

- `ainess start` 先解析参数、加载指定的环境文件，再导入配置并调用应用的 `start({ signal })`。等待插件和入口就绪时，CLI 保持进程运行。启动期限由应用配置中的 `startupTimeoutMs` 控制，省略时持续等待就绪。 [应用装配与启动配置](../framework/README.md)
- 收到 `SIGINT` 或 `SIGTERM` 时，CLI 结束配置加载的等待或取消正在进行的启动。应用就绪后收到信号或事件循环空闲时，CLI 保持进程存活直到 `running.stop()` 完成。成功停止后，CLI 等待标准输出和标准错误写完，使用应用设置的 `process.exitCode` 退出，默认状态码为 `0`。开发态 Next.js 在新进程中重新启动。 [Next.js 重启](../http-next/README.md#开发与生产)
- 未知命令、未知选项和缺失的选项值会报错。配置模块在进程空闲时仍未完成求值，CLI 会报告加载失败。配置加载、`start()` 或 `stop()` 将错误传给 CLI 时，CLI 输出错误并以非零状态退出。

## 验证

在仓库根目录运行 `pnpm test`，或执行 `pnpm build` 后运行 `node --test packages/cli/test/cli.test.js`。测试用真实子进程验证命令帮助、参数检查、环境文件加载顺序、配置加载、启动等待、端口冲突、TCP 注册发现、信号清理和输出刷新。 [CLI 测试](test/cli.test.js)
