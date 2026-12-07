# @ainess/runtime 开发指引

公开契约和装配示例见[使用手册](README.md)。

- 主入口提供浏览器与 Node 共用的退避计算、计时范围校验、单调截止时间计算与比较、可取消等待和 Standard Schema 校验能力检查，无运行时依赖。执行 Schema 校验的消费方用 `captureStandardSchemaValidator()` 一次读取和复用已检查的函数及其 `~standard` 接收者。各消费方决定重试、定时器、取消、校验选项和错误策略。
- 主入口提供可取消等待、`observeAbort()` 和 `createAbortScope()`。浏览器优先用原生 `AbortSignal.any()`，缺少时用 `Request.signal` 观察中止。在兼容路径上，观察者同步中止另一来源时，组合使用 Runtime 先观察到的原因。组合信号由调用方在作用域结束时清理。Node 专用等待通过 `addAbortListener()` 观察中止。
- `/abort` 使用 Node 的中止监听。在任一等待入口，工作及其资源仍归调用方，等待取消后也会观察原任务的完成或拒绝。
- `matchesTcpBinding()` 用于比较当前和实际 TCP 绑定与候选绑定。`/abort` 的 `withStartupSignal()` 只在异步启动期间转发中止。协议包决定监听地址、何时发布候选和资源清理方式。
- 主入口与 `/abort` 共用 `isAbortFromSignal()`，识别同一信号的取消原因及 Node 用 `ABORT_ERR` 包装的同一原因，调用方据此区分取消和同期发生的其他失败。主入口可在浏览器使用。
- `/cordis` 集中适配 Cordis Fiber 状态、事件和激活代次。`normalizeInject()` 校验并复制可选的服务名数组，消费包维护自己的必需服务。Cordis 由宿主提供为可选 peer。资源由调用方等待并释放。
- 运行 `pnpm test` 验证退避、计时边界、取消等待、卸载及消费包的实际装配。
