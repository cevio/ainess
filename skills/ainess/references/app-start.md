# @ainess/app-start

应用只需要从命令行运行 ESM 配置时，安装 `@ainess/app-start` 作为生产依赖。宿主提供 `@ainess/framework`、Cordis 和配置使用的插件。独立注册中心与配置中心的命令见完整 CLI，`ainess start` 共用应用启动实现。 [包手册](https://github.com/cevio/ainess/blob/main/packages/app-start/README.md) · [完整 CLI](cli.md)

在应用根保存框架示例中的 `ainess.config.mjs` 并安装对应依赖，查看帮助并启动应用。 [应用配置示例](framework.md#声明应用)

```sh
pnpm exec ainess-start --help
pnpm exec ainess-start
```

在另一个终端运行 `curl http://127.0.0.1:3000/health`，应得到 `{"ok":true}`。验证后在启动终端按 `Ctrl+C`，等待应用释放资源并退出。

已有以下构建产物和环境文件时，可用这条命令替代上面的启动命令。

```sh
pnpm exec -- ainess-start --config-file ./dist/ainess.config.js --env-file .env
```

配置和环境文件相对路径从工作目录解析。命令先加载环境文件再导入配置。`SIGINT` 或 `SIGTERM` 取消启动等待，或在应用就绪后调用 `stop()`。已就绪应用在事件循环空闲时也会停止。命令在 `stop()` 完成前保持进程存活。配置加载、启动与清理失败时报错并以非零状态退出。

开发脚本可用 `import.meta.resolve('@ainess/app-start/bin')` 查找子进程入口。自定义 Commander 可执行入口可从 `@ainess/app-start/command` 复用选项、生命周期和信号处理。 [装配接口](https://github.com/cevio/ainess/blob/main/packages/app-start/README.md#命令入口和装配)
