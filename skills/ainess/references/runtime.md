# 运行时辅助

传输实现通过 `@ainess/runtime` 的 `backoffDelay()` 计算有上限的带抖动重试间隔，用 `isTimerDelay(value, minimum?)` 复用 `maximumTimerDelay` 的整数毫秒边界。调用方决定计时、重置和错误策略。

传入已校验的毫秒数用 `deadlineAfter(delayMs?)` 得到本地单调截止时间，省略时返回 `Infinity`。用 `deadlineReached(at)` 在提交结果前检查是否到期。定时器与超时处理由调用方管理。

用 `hasStandardSchemaValidator(value)` 检查声明的 `~standard.validate` 是否可调用。需要执行校验的入口用 `captureStandardSchemaValidator(value)` 一次取得已检查的函数，调用时沿用其 `~standard` 接收者。传输和领域入口各自决定必填规则及校验结果的处理方式。

需要中止对已开始任务的等待时，浏览器使用 `@ainess/runtime` 的 `waitForSignal(task, signal?)`，Node 使用 `@ainess/runtime/abort` 的同名入口。两者均以原信号的原因拒绝等待。浏览器用 `observeAbort(signal, listener)` 观察后续中止并在结束时注销，用 `createAbortScope(signals)` 组合多个中止来源并在作用域结束时 `dispose()`。缺少 `AbortSignal.any()` 时使用浏览器的 `Request.signal`，观察者同步中止另一来源时保留 Runtime 先观察到的原因。任务的所有权仍归调用方，由它负责取消 I/O 或释放迟到的资源。Cordis 插件用 `@ainess/runtime/cordis` 观察 Fiber 激活、重配或卸载，使用 `normalizeInject(inject, label)` 校验并复制可选服务名名单，再添加插件自身必需的服务。

清理流程可用 `isAbortFromSignal(error, signal)` 区分同一信号的取消与独立失败。主入口可在浏览器使用，Node 专用 `/abort` 也导出同一函数。结果只匹配精确原因及携带同一 `cause` 的 Node `ABORT_ERR`。

TCP 配置适配器可以复用 `matchesTcpBinding(bound, current, next)` 判断候选是否沿用实际绑定。Node 的 `withStartupSignal(signal, start)` 从 `/abort` 导入，在 `start(startupSignal)` 执行期间转发中止，结束时解除关联。监听器发布和清理仍由调用方管理。

[公开契约与可运行示例](https://github.com/cevio/ainess/blob/main/packages/runtime/README.md)
