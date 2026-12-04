# @ainess/cli 开发指引

公开命令和启动示例见[使用手册](README.md)。

- `src/cli.ts` 通过 Commander 注册 `ainess` 命令和选项，用 `parseAsync()` 等待命令完成。新增子命令在同一个 `Command` 实例上注册，根命令和子命令的帮助由声明生成。Commander 的退出码经统一出口返回。命令成功停止后沿用进程的 `process.exitCode`，退出前等待标准输出和标准错误写完。
- `ainess start [--config-file <file>] [--env-file <file>]` 从 [@ainess/app-start](../app-start/README.md) 复用选项、环境文件加载、ESM 配置和启动动作。应用配置默认为 `ainess.config.mjs`，调用框架的公开 `start({ signal })` 与 `stop()`。
- `ainess registry --port <port> [--host <host>]` 在当前进程调用 `RegistryServer.listen({ host, port }, { signal })`，绑定就绪后打印实际地址。CLI 在入口把端口校验为 0–65535 的十进制整数，默认监听 `127.0.0.1`。注册和发现契约由 `@ainess/registry-server` 维护。
- `ainess config-center --registry-port <port>` 将 Registry 地址以及可选的服务 `--host`、`--port` 与 `--directory` 传给 `ConfigCenterServer.listen()`。CLI 负责命令参数、输出和进程信号，配置目录、监听默认值、登记和推送由 Server 包负责。
- `@ainess/app-start/command` 管理 `SIGINT`、`SIGTERM` 和退出前输出刷新。`start` 复用精简命令的应用生命周期，收到信号或应用自然空闲后，保持进程存活直到 `running.stop()` 完成。服务命令等待 `server.close()`。
- 服务启动的取消须能关联到本次进程信号。不属于本次取消的启动失败经命令出口报告。
- Commander、`@ainess/app-start`、`@ainess/registry-server` 和 `@ainess/config-center-server` 是 CLI 的运行依赖。使用 `ainess start` 的应用自行声明配置所需的 Framework 和插件。CLI 的 Framework、HTTP、Cordis、Registry 客户端和配置中心客户端直接依赖用于测试。发布产物通过 `bin.ainess` 公开命令入口，shebang 把 `--` 传给 Node，应用参数随后交给 Commander 解析。
- `files` 列出 CLI 实际使用的编译产物。打包测试在 tarball 中核对清单，避免增量构建遗留的文件随包发布。
- 运行根目录的 `pnpm test`，或构建工作区后执行 `node --test packages/cli/test/cli.test.js`。测试用真实子进程验证帮助、参数、环境文件、配置加载、启动等待、端口绑定失败、TCP 注册发现、信号清理和输出刷新。Create 的打包集成测试从独立项目安装完整 CLI，核对生产依赖树和命令帮助。
