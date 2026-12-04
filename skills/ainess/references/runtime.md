# 运行时辅助

传输实现通过 `@ainess/runtime` 的 `backoffDelay()` 计算有上限的带抖动重试间隔，用 `isTimerDelay(value, minimum?)` 复用 `maximumTimerDelay` 的整数毫秒边界。调用方决定计时、重置和错误策略。

传入已校验的毫秒数用 `deadlineAfter(delayMs?)` 得到本地单调截止时间，省略时返回 `Infinity`。用 `deadlineReached(at)` 在提交结果前检查是否到期。定时器与超时处理由调用方管理。

用 `hasStandardSchemaValidator(value)` 检查声明的 `~standard.validate` 是否可调用。传输和领域入口各自决定必填规则及校验结果的处理方式。

需要中止对已开始任务的等待时，浏览器使用 `@ainess/runtime` 的 `waitForSignal(task, signal?)`，Node 使用 `@ainess/runtime/abort` 的同名入口。任务的所有权仍归调用方，由它负责取消 I/O 或释放迟到的资源。Cordis 插件用 `@ainess/runtime/cordis` 观察 Fiber 激活、重配或卸载，使用 `normalizeInject(inject, label)` 校验并复制可选服务名名单，再添加插件自身必需的服务。

[公开契约与可运行示例](https://github.com/cevio/ainess/blob/main/packages/runtime/README.md)
