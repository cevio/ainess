# @ainess/framework 开发指引

公开接口和装配示例见[使用手册](README.md)。

- `defineApp(config)` 接收 `AppConfig` 或同步、异步的 `AppConfigFactory`。对象参数在定义时校验，工厂在每次 `start({ signal })` 时求值和校验，再创建根 Context。启动中止会取消等待并丢弃迟到的工厂结果。`AppStartOptions` 提供可选的启动信号，工厂可以用它取消配置 I/O。
- `plugins` 和 `entries` 接受只读数组，`false` 跳过该项。`use(plugin, options)` 沿用 `Context.plugin()` 的参数类型，并使用 `plugin.name` 作为诊断显示名。准备计划时捕获已检查的 `mount`，保留安装项作为接收者。每次挂载须在传入的 Context 中生成新的子 Fiber。挂载失败、启动失败、提前卸载和超时都显示安装项的原始下标，支持用位置区分同名或匿名项。原始失败用 `cause` 传播，超时列出可识别的缺失依赖。
- `defineService(name, { inject?, setup })` 返回可装配的 `ServiceDefinition`。该 Fiber 通过 Cordis 等待 `inject`，再调用 `setup(ctx, { signal })`。`setup` 返回 API 对象或函数，Framework 在成功且当前激活仍有效时用 `ctx.provide()` 发布。用 `InferService` 提取 API 类型。服务用 `ctx.effect()` 登记清理，启动信号在卸载或激活被替换时取消合作式 I/O。
- `services` 接受路径、文件 URL 或 `false`。默认工作目录下的 `src/services` 可缺失。Framework 用 `@ainess/loader` 扫描 `*.service.{js,mjs,ts,mts}`，先验证默认导出与目录内重名，再挂载。中止时结束等待并丢弃迟到的导入结果。
- 每次 `app.start({ signal? })` 创建独立的根 `Context`。目录服务与 `plugins` 同组挂载并等待激活，再挂载 `entries`。入口按下标逐项挂载，每次等待已挂载的 Fiber 就绪后继续。等待中通过 `Fiber.await()` 传播失败，同时检查 Fiber 激活状态和提前卸载。省略 `startupTimeoutMs` 时持续等待就绪。装配期限从配置校验完成后以单调时钟计时，覆盖目录发现、插件与全部入口。挂载、等待及报告就绪前均检查期限。启动信号可覆盖配置准备和装配。
- 入口共享一个子 Fiber 作为清理边界，并从根 Context 获取服务。每个入口插件拥有接收工作的时间与排空方式。所有已配置的 Fiber 激活后，`start()` 返回 `{ ctx, stop }`。启动失败、超时、取消或正常停止时，先卸载入口作用域，等待入口并发清理后再卸载根 Fiber。`stop()` 在触发卸载前登记清理 Promise，重复或重入调用共享该 Promise。
- 应用宿主和 [@ainess/app-start](../app-start/README.md) 通过公开的 `AppDefinition.start()` 与 `RunningApp.stop()` 使用同一个生命周期。配置文件加载、进程信号和退出码由调用方管理，完整 [@ainess/cli](../cli/README.md) 也复用该启动入口。
- 运行时依赖 Node.js、`@ainess/loader` 和宿主的 Cordis，通过 `@ainess/runtime` 复用可取消等待与启动期限校验。运行根目录 `pnpm test` 验证目录服务、同组注入、配置工厂、启动回滚、多入口排空、资源清理和类型推导。
