# @ainess/framework 开发指引

公开接口和装配示例见[使用手册](README.md)。

- `defineApp(config)` 接收 `AppConfig` 或同步、异步的 `AppConfigFactory`。对象参数在定义时校验，工厂在每次 `start({ signal })` 时求值和校验，再创建根 Context。启动中止会取消等待并丢弃迟到的工厂结果。`AppStartOptions` 提供可选的启动信号，工厂可以用它取消配置 I/O。
- `plugins` 和 `entries` 是命名的 Cordis 插件安装项，`false` 跳过该项。`use(plugin, options)` 沿用 `Context.plugin()` 的参数类型。准备装配计划时捕获已检查的 `mount`，保留安装项作为接收者。需要按启动切换安装项时使用配置工厂。每次挂载须在传入的 Context 中生成新的子 Fiber。
- 每次 `app.start({ signal? })` 创建独立的根 `Context`。先挂载整批 `plugins` 并等待激活，再挂载 `entries`。插件通过 Cordis 的 `inject` 声明依赖。`Fiber.await()` 传播启动失败，应用同时检查 Fiber 的激活状态。省略 `startupTimeoutMs` 时持续等待就绪。装配期限从配置校验完成后以单调时钟计时，挂载、等待及报告就绪前均检查期限。启动信号可覆盖配置准备和装配。
- 入口共享一个子 Fiber 作为清理边界，并从根 Context 获取服务。每个入口插件拥有接收工作的时间与排空方式。所有已配置的 Fiber 激活后，`start()` 返回 `{ ctx, stop }`。启动失败、超时、取消或正常停止时，先卸载入口作用域，等待入口并发清理后再卸载根 Fiber。`stop()` 在触发卸载前登记清理 Promise，重复或重入调用共享该 Promise。
- 应用宿主和 [@ainess/app-start](../app-start/README.md) 通过公开的 `AppDefinition.start()` 与 `RunningApp.stop()` 使用同一个生命周期。配置文件加载、进程信号和退出码由调用方管理，完整 [@ainess/cli](../cli/README.md) 也复用该启动入口。
- 运行时依赖 Node.js 和宿主的 Cordis，通过 `@ainess/runtime` 复用配置工厂的可取消等待与启动期限校验。包内测试使用原生 Cordis 插件验证 `defineApp()` 和 `use()`，覆盖配置工厂、注入就绪、启动回滚、多入口排空和资源清理。根目录 `pnpm test` 同时验证选项和配置类型推导。
