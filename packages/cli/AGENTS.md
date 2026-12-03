# @ainess/cli 开发指引

公开命令和启动示例见[使用手册](README.md)。

- `src/cli.ts` 通过 Commander 注册 `ainess` 命令和选项，用 `parseAsync()` 等待命令完成。新增子命令在同一个 `Command` 实例上注册，根命令和子命令的帮助由声明生成。Commander 的退出码经统一出口返回。命令成功停止后沿用进程的 `process.exitCode`，退出前等待标准输出和标准错误写完。
- `ainess start [--config-file <file>] [--env-file <file>]` 从工作目录解析路径，应用配置默认为 `ainess.config.mjs`。校验命令参数后先通过 `process.loadEnvFile()` 加载指定环境文件，再导入应用配置。配置默认导出 `defineApp()` 的结果，CLI 通过 `@ainess/framework` 的公开 `AppDefinition` 和 `RunningApp` 契约调用 `start({ signal })` 与 `stop()`。
- `ainess registry --port <port> [--host <host>]` 在当前进程调用 `RegistryServer.listen({ host, port }, { signal })`，绑定就绪后打印实际地址。CLI 在入口把端口校验为 0–65535 的十进制整数，默认监听 `127.0.0.1`。注册和发现契约由 `@ainess/registry-server` 维护。
- `ainess config-center --registry-port <port>` 将 Registry 地址以及可选的服务 `--host`、`--port` 与 `--directory` 传给 `ConfigCenterServer.listen()`。CLI 负责命令参数、输出和进程信号，配置目录、监听默认值、登记和推送由 Server 包负责。
- CLI 负责将 `SIGINT` 或 `SIGTERM` 转为启动取消或停机。等待应用就绪期间保持进程运行，由框架应用配置管理启动期限和 Cordis 装配。就绪后，`start` 等待 `running.stop()`，`registry` 等待 `server.close()`。
- `@ainess/framework` 由宿主通过 peer dependency 提供。Commander、`@ainess/registry-server` 和 `@ainess/config-center-server` 是 CLI 的运行依赖。HTTP、Cordis、Registry 客户端和配置中心客户端的直接引用用于测试。发布产物通过 `bin.ainess` 公开命令入口，shebang 把 `--` 传给 Node，应用参数随后交给 Commander 解析。
- 运行根目录的 `pnpm test`，或构建工作区后执行 `node --test packages/cli/test/cli.test.js`。测试用真实子进程验证帮助、参数、环境文件、配置加载、启动等待、端口绑定失败、TCP 注册发现、信号清理和输出刷新。打包时从独立项目安装 `@ainess/cli` 和 `@ainess/framework`，通过 `pnpm exec -- ainess start` 验证环境文件和应用配置的加载顺序。
