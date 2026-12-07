# @ainess/runtime

提供跨传输的退避、计时范围检查、可取消等待和 Cordis 插件装配辅助。调用方管理重试次数、计时器、资源及错误策略。

## 配置与接入

在 Node.js 或浏览器中，从 `@ainess/runtime` 导入通用函数。Node.js 的启动取消通过 `@ainess/runtime/abort` 接入，Cordis 装配通过 `@ainess/runtime/cordis` 接入并由宿主提供 Cordis。调用方直接提供时限、信号、Schema 或 Context。如果这些值来自配置中心，由调用方读取和校验后传入。Runtime 的代码入口是函数和类型，宿主拥有业务文件的发现和装配。

## 公开 API

### 时间、退避与 Schema

- 主入口的 `backoffDelay(initialDelayMs, maximumDelayMs, attempt, round?, random?)` 返回下一次重试的毫秒数。调用方校验两个正整数时长和非负尝试次数。首次使用 `attempt: 0`，每次翻倍并限制在上限，在当前间隔的一半至全部之间采样，最小返回 1ms。`round` 接收采样的毫秒数并返回取整结果，默认 `Math.round`。`random` 是 0 到 1 的采样值，默认取 `Math.random()` 的结果。入口可用于浏览器。
- 主入口的 `maximumTimerDelay` 是最大整数毫秒间隔，值为 `2_147_483_647`。配置解析可以用它限制传入定时器的时长。
- 主入口的 `isTimerDelay(value, minimum?)` 检查值是否为 `minimum` 到 `maximumTimerDelay` 的整数毫秒，包含两个端点。`minimum` 默认 `1`，上限为 `2_147_483_647`。允许零值的调用传 `0`，错误类型和提示由调用方决定。
- 主入口的 `deadlineAfter(delayMs?)` 将已校验的毫秒数换算为本地单调时钟上的截止时间，省略时返回 `Infinity`。`deadlineReached(at)` 在当前时间达到或超过该时间时返回 `true`，`Infinity` 表示无限等待。两者可用于浏览器和 Node。调用方负责定时器、取消和错误。
- 主入口的 `matchesTcpBinding(bound, current, next)` 比较现有 TCP 监听的实际 `{ address, port }` 与当前和候选的 `{ host?, port }`。候选的主机和端口分别等于当前选项或实际绑定值时返回 `true`，例如把 `port: 0` 固定为系统实际分配的端口。调用方决定何时复用或更换监听器。
- 主入口的 `hasStandardSchemaValidator(value)` 检查 `value['~standard'].validate` 是否可调用，返回布尔值。入口需要执行验证时用 `captureStandardSchemaValidator(value)` 捕获当前校验函数及其 `~standard` 接收者。它返回可复用的 `(input) => result`，或在没有可调用的校验函数时返回 `undefined`。Schema 的同步结果、异步结果和异常原样交给调用方处理。

### 取消与等待

- 主入口和 Node 专用的 `@ainess/runtime/abort` 均提供 `waitForSignal(task, signal?)`。传入已开始的 Promise 或 thenable。中止时以 `signal.reason` 拒绝等待，即使信号上的其他监听停止事件传播。异步任务的结果或拒绝始终会被观察。调用方需要在有副作用的工作开始前检查信号，并负责停止任务和清理迟到的资源。
- Node 专用的 `withStartupSignal(signal, start)` 返回 `Promise<T>`，其中 `T` 是 `start(startupSignal)` 的结果。执行期间转发中止，并在完成时解除关联。资源可以留用 `startupSignal`，原信号之后的中止由调用方按停机协议处理。已经中止的信号会阻止调用 `start`。启动返回前原信号发生中止时以其原因拒绝，启动回调自身的失败也会传播。调用方负责失败后的资源清理。
- 主入口的 `observeAbort(signal, listener)` 订阅后续中止，触发一次，返回注销函数。调用方在开始工作前处理已中止的信号，结束时注销。支持 `AbortSignal.any()` 时使用原生组合信号，旧浏览器复用 `Request.signal` 的依赖信号。这里只构造 `Request` 对象，实际网络操作由调用方发起。
- 主入口的 `createAbortScope(signals)` 返回 `{ signal, dispose }`。输入中有已中止的信号时，按输入顺序使用第一个已中止的原因。运行中优先使用原生组合信号。在兼容路径上，Runtime 在调用观察者前记录中止顺序，观察者同步中止另一来源时，组合仍采用 Runtime 先观察到的原始原因。作用域结束后调用 `dispose()` 释放兼容路径上的订阅。
- 主入口和 `@ainess/runtime/abort` 都提供 `isAbortFromSignal(error, signal?)`。信号已中止且错误为其原因，或 Node 的 `ABORT_ERR` 携带同一 `cause` 时返回 `true`。跨浏览器与 Node 的消费方通过主入口复用这一判断。调用方仍负责错误传播和资源清理。

### Cordis 装配

- `captureFiberScope(ctx)` 在启动异步工作前调用，返回 `{ owns, isCurrent }`。`owns(fiber)` 判断该 Fiber 是否是捕获时的当前 Fiber 或祖先。`isCurrent()` 检查原激活是否仍有效，适合在发布异步结果前调用。
- `watchStartupInterruption(ctx, cancel)` 在启动阶段调用，当前 Fiber 或祖先卸载、启动被更新替换时执行 `cancel`。回调可同步完成或返回 Promise。启动结束时调用返回的清理函数。
- `waitForFiberActivation(ctx, fiber)` 监听传入 Fiber 在该 Context 下的状态。Fiber 激活或被卸载时以 `Promise<void>` 完成，启动错误原样传播。调用方需要区分两种完成状态时检查 Fiber。
- `DependencyName` 是 Cordis Context 的字符串服务键。`InjectedServices<Inject>` 按注入列表提取对应服务类型。服务出现在所有可能的注入元组中时为必需项。
- `@ainess/runtime/cordis` 的 `normalizeInject(inject, label)` 返回独立的服务名数组，保留输入顺序和重复项。省略名单时返回空数组。非数组、空槽或非空字符串以外的项会抛出包含 `label` 的 `TypeError`。调用方添加自身要求的服务，并决定是否合并重复项。

## 示例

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
