# @ainess/app-start 开发指引

公开命令、装配接口和示例见[使用手册](README.md)。

- `ainess-start` 启动应用配置。`src/cli.ts` 和 [@ainess/cli](../cli/README.md) 的 `ainess start` 使用同一份 Commander 选项声明、应用加载和进程生命周期。新增或变更共同选项在 `src/command.ts` 完成。
- 启动入口以工作目录解析配置和环境文件路径，先加载环境文件再用 ESM 导入配置。默认配置为 `ainess.config.mjs`。导入后一次读取 `AppDefinition.start` 并用原应用作为接收者调用，停止通过 `RunningApp.stop()` 完成。插件装配、启动期限和资源排空由应用及插件拥有。
- 命令将 `SIGINT`、`SIGTERM` 转为启动取消或停止。已就绪应用没有活跃句柄时也会自然进入停止流程。启动和停止期间保持进程存活，清理后刷新标准输出和标准错误。`watchShutdown()` 只管理当前进程的信号监听，调用者负责释放资源并注销监听。
- 只在取得 `RunningApp` 前忽略本次启动的取消原因。`RunningApp.stop()` 抛出的错误由命令报告，包括与启动信号原因相同的错误。
- 运行依赖只有 Commander。应用自行安装框架、Cordis 和所用插件。Framework 类型只用于本包的源码检查。`./bin` 用于开发脚本解析已安装的执行入口，`./command` 提供命令装配与进程信号接口。
- 根目录 `pnpm test` 覆盖完整 CLI 的共同启动行为。涉及发布入口、生产依赖或生成应用的启动行为时，构建工作区后另行运行 `pnpm --filter @ainess/create test:packed`，验证打包产物的生产依赖、参数帮助、启动就绪、HTTP 响应和停机。该测试可能访问上游依赖仓库。
