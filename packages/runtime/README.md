# @ainess/runtime

提供跨传输的退避、计时范围检查、可取消等待和 Cordis 插件装配辅助。调用方管理重试次数、计时器、资源及错误策略。

- 主入口的 `backoffDelay(initialDelayMs, maximumDelayMs, attempt, round?, random?)` 返回整数毫秒。调用方校验正整数时长和非负尝试次数。首次使用 `attempt: 0`，每次翻倍并限制在上限，在当前间隔的一半至全部之间采样，最小返回 1ms。默认使用 `Math.round` 和 `Math.random()`。入口可用于浏览器。
- 主入口的 `isTimerDelay(value, minimum?)` 检查值是否为 `minimum` 到 `maximumTimerDelay` 的整数毫秒，包含两个端点。`minimum` 默认 `1`，上限为 `2_147_483_647`。允许零值的调用传 `0`，错误类型和提示由调用方决定。
- 主入口的 `deadlineAfter(delayMs?)` 将已校验的毫秒数换算为本地单调时钟上的截止时间，省略时返回 `Infinity`。`deadlineReached(at)` 在当前时间达到或超过该时间时返回 `true`，`Infinity` 表示无限等待。两者可用于浏览器和 Node。调用方负责定时器、取消和错误。
- 主入口的 `hasStandardSchemaValidator(value)` 检查 `value['~standard'].validate` 是否可调用，返回布尔值。入口需要执行验证时用 `captureStandardSchemaValidator(value)` 捕获当前校验函数及其 `~standard` 接收者。它返回可复用的校验函数，或在没有可调用的校验函数时返回 `undefined`。调用方决定 Schema 可选性以及验证错误的处理。
- 主入口和 Node 专用的 `@ainess/runtime/abort` 均提供 `waitForSignal(task, signal?)`。传入已开始的 Promise 或 thenable。中止时以 `signal.reason` 拒绝等待，即使信号上的其他监听停止事件传播。异步任务的结果或拒绝始终会被观察。调用方需要在有副作用的工作开始前检查信号，并负责停止任务和清理迟到的资源。
- 主入口的 `observeAbort(signal, listener)` 订阅后续中止，触发一次，返回注销函数。调用方在开始工作前处理已中止的信号，结束时注销。支持 `AbortSignal.any()` 时使用原生组合信号，旧浏览器复用 `Request.signal` 的依赖信号。这里只构造 `Request` 对象，实际网络操作由调用方发起。
- 主入口的 `createAbortScope(signals)` 返回 `{ signal, dispose }`。输入中有已中止的信号时，按输入顺序使用第一个已中止的原因。运行中优先使用原生组合信号。在兼容路径上，Runtime 在调用观察者前记录中止顺序，观察者同步中止另一来源时，组合仍采用 Runtime 先观察到的原始原因。作用域结束后调用 `dispose()` 释放兼容路径上的订阅。
- 主入口和 `@ainess/runtime/abort` 都提供 `isAbortFromSignal(error, signal?)`。信号已中止且错误为其原因，或 Node 的 `ABORT_ERR` 携带同一 `cause` 时返回 `true`。跨浏览器与 Node 的消费方通过主入口复用这一判断。调用方仍负责错误传播和资源清理。
- `@ainess/runtime/cordis` 由应用提供 Cordis。它导出 `captureFiberScope(ctx)`、`watchStartupInterruption(ctx, cancel)`、`waitForFiberActivation(ctx, fiber)`，以及 `DependencyName` 和 `InjectedServices<Inject>` 类型。捕获的作用域用 `owns(fiber)` 判断当前 Fiber 或祖先，用 `isCurrent()` 检查原激活是否仍有效。监听函数返回清理回调。就绪等待在 Fiber 激活或被卸载时完成，启动错误原样传播。
- `@ainess/runtime/cordis` 的 `normalizeInject(inject, label)` 返回独立的服务名数组，保留输入顺序和重复项。省略名单时返回空数组。非数组、空槽或非空字符串以外的项会抛出包含 `label` 的 `TypeError`。调用方添加自身要求的服务，并决定是否合并重复项。

```js
import assert from 'node:assert/strict'
import { deadlineAfter, deadlineReached, isTimerDelay } from '@ainess/runtime'
import { waitForSignal } from '@ainess/runtime/abort'

const timeoutMs = 500
assert.ok(isTimerDelay(timeoutMs))
const deadline = deadlineAfter(timeoutMs)
const signal = AbortSignal.timeout(timeoutMs)
signal.throwIfAborted()
assert.equal(await waitForSignal(Promise.resolve('ready'), signal), 'ready')
if (deadlineReached(deadline)) throw new Error('Timed out')
```

```js
import { Context } from '@deepseek-ai/cordis'
import { normalizeInject, waitForFiberActivation } from '@ainess/runtime/cordis'

const app = new Context()
try {
  const fiber = app.plugin({
    inject: normalizeInject(['ready'], 'example inject'),
    apply(ctx) { console.log(ctx.get('ready')) },
  })
  await app.plugin(ctx => { ctx.provide('ready', true) }).await()
  await waitForFiberActivation(app, fiber)
} finally {
  await app.fiber.dispose()
}
```

使用 `pnpm --filter @ainess/runtime run build` 编译。根目录 `pnpm test` 验证退避计算、注入就绪、卸载以及各消费包的实际装配。
