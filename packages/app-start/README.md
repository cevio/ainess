# @ainess/app-start

`ainess-start` 运行 Ainess 应用的配置文件。它依赖 Commander，需要 Node.js 22.12.0 或更高版本。应用自行安装 `@ainess/framework`、`@deepseek-ai/cordis` 和配置使用的插件，并遵循所用插件的 Node.js 要求。启动注册中心或配置中心的命令由 [@ainess/cli](../cli/README.md) 提供，完整 CLI 的 `ainess start` 使用同一份启动逻辑。

## 启动应用

先把示例保存为应用目录的 `ainess.config.mjs`，并安装示例依赖。下列命令启动 HTTP 服务。访问 `http://127.0.0.1:3000/health` 得到 `{"ok":true}`，按 `Ctrl+C` 可停止并等待资源清理。 [应用配置示例](../framework/README.md#快速开始)

```sh
pnpm add @ainess/app-start @ainess/framework @deepseek-ai/cordis @ainess/http
pnpm exec ainess-start --help
pnpm exec ainess-start
```

可用 `pnpm exec -- ainess-start --config-file ./dist/ainess.config.js --env-file .env` 指定文件。两个相对路径均从工作目录解析。配置默认读取 `ainess.config.mjs` 并以 ESM 加载。指定环境文件时先调用 `process.loadEnvFile()`，再导入配置。进程中已有的环境变量优先。

配置默认导出应用定义。命令读取 `start` 后以该定义作为接收者调用，等待 `start({ signal })` 完成。启动期限由应用配置中的 `startupTimeoutMs` 决定。`SIGINT` 和 `SIGTERM` 取消启动等待，或在就绪后触发 `stop()`。已就绪应用在事件循环空闲时也会进入停止流程。命令保持进程存活直到 `stop()` 完成，包括等待已调用 `unref()` 的定时器。退出前刷新标准输出和标准错误，成功时沿用应用的 `process.exitCode`（默认为 `0`），配置、启动或清理失败时报告错误并以非零状态退出。 [应用生命周期](../framework/README.md#就绪失败与停止)

启动信号导致的启动取消按正常退出处理。`stop()` 拒绝会报告清理失败，即使拒绝的原因与启动信号的原因相同。

## 命令入口和装配

- `ainess-start` 通过 `bin` 发布。需要在另一个脚本中启动子进程时，可以用 `fileURLToPath(import.meta.resolve('@ainess/app-start/bin'))` 找到可交给 Node 执行的文件。
- `@ainess/app-start/command` 为 Commander 入口提供 `createProcessCommand(name)`、`configureStartCommand(command)`、`requireOptionValue(command, option)` 和 `runCommand(program)`。先创建命令再注册子命令，退出处理才能传给子命令。启动选项和动作由 `configureStartCommand()` 加入传入命令。`requireOptionValue()` 给指定选项添加缺值检查，只把明确传入的值作为参数使用。`runCommand()` 解析当前进程参数、等待动作、刷新输出并退出，供可执行入口调用。
- 同一子路径的 `watchShutdown(reason?)` 返回 `signal`、`shutdown`、`abort(cause?)` 和 `dispose()`。收到进程退出信号或调用 `abort()` 后，信号取消且 `shutdown` 完成。调用方在停止或出错后调用 `dispose()` 移除信号监听。

## 验证

构建工作区后，执行 `node --test packages/cli/test/cli.test.js` 验证共用的配置、参数、启动失败和停机逻辑。执行 `pnpm --filter @ainess/create test:packed` 验证打包命令能够在独立项目的生产依赖安装中服务请求并退出。
