# @ainess/websocket-shared

命名 WebSocket 端点的公共协议。`@ainess/websocket` 和 `@ainess/websocket-client` 使用同一套帧和流类型。本包使用浏览器和 Node.js 共有的 JavaScript API，通过 `@ainess/runtime` 复用可取消等待。

端口、路由目录和配置中心由服务端装配，客户端地址与重连预算由调用方传入。使用本包时直接传帧、容量、异步源或取消信号。 [服务端装配](../websocket/README.md#应用装配) · [客户端接入](../websocket-client/README.md#接入)

## 公开入口

| 从 `@ainess/websocket-shared` 导入 | 契约 |
| --- | --- |
| `WebSocketMethodMode` | `Unary = 0`、`ClientStream = 1`、`ServerStream = 2`、`Bidi = 3`。数值与 `@ainess/rpc` 的模式对齐。 |
| `isWebSocketMethodMode(value: unknown)` | 返回模式类型守卫，用于把外部值缩小到枚举的四个成员。 |
| `hasStreamingInput(mode)`、`hasStreamingOutput(mode)` | 接收已校验的 `WebSocketMethodMode`，返回布尔值，分别表示是否有输入流或输出流。 |
| `encodeWebSocketFrame(frame: WebSocketFrame): string` | 发送前按 `JSON.stringify()` 生成文本，业务数据可省略。循环引用等序列化错误沿用 JSON 的异常。 |
| `decodeWebSocketFrame(message: string \| Uint8Array): WebSocketFrame` | 在入站边界验证消息类型与信封。仅文本消息能成功解码，二进制及非法消息抛出 `WebSocketEndpointError('PROTOCOL_ERROR')`。JSON 解析错误保留 `cause`，业务数据由应用校验。 |
| `new WebSocketEndpointError(code, message?, options?)` | 用于协议错误或应用希望公开的错误。接收字符串 `code`、可选 `message`（默认等于 `code`）和 `ErrorOptions`。同一 JavaScript 运行环境中的同版本安装可互相用 `instanceof` 识别。线协议只发送公开的 `code` 和 `message`。 |
| `new WebSocketBufferBudget(maxBytes, maxMessages)` | 多个队列可以共享这组字节数和分片数上限。`reserve(bytes): boolean` 尝试占用一个分片及对应字节。`release(bytes, messages = 1): void` 归还已预订的容量。 |
| `new WebSocketStreamQueue<Value>(budget?)` | 返回可异步迭代的队列。省略 `budget` 时调用方负责限制积压。队列读写和终态见下文。 |
| `waitWithAbort<Value>(work: PromiseLike<Value>, signal: AbortSignal): Promise<Value>` | 用于等待一个已开始的异步操作，原结果或异常沿用任务契约。信号取消时以 `signal.reason` 拒绝等待，结束后清理监听，并继续观察原任务的结果。没有 `AbortSignal.any()` 时使用 Runtime 的原生 `Request.signal` 兼容路径。 |
| `pumpWebSocketStream(source, signal, write, onDetachedError?): Promise<void>` | `source` 是异步可迭代对象。顺序消费它并等待 `write(value)` 返回或完成，输入读完后解决。取消以 `signal.reason` 拒绝，并对已经创建的迭代器调用 `return()`。可选 `onDetachedError(error)` 接收独立的迟到读写错误和迭代器清理失败，观察器的失败不会改变已完成的结果。 |

`WebSocketStreamQueue` 的方法按顺序传递分片，有等待读者时直接交付。共享容量在分片被读取、失败后清空或丢弃时归还。

| 方法 | 行为 |
| --- | --- |
| `tryPush(value, bytes): boolean` | 可接收时立即交付或按字节计费入队。容量不足或队列已结束时返回 `false`。 |
| `push(value): void` | 按零字节入队。活跃队列达到分片上限时抛出 `RangeError`，已结束队列会忽略新值。 |
| `next(): Promise<IteratorResult<Value>>`、`[Symbol.asyncIterator]()` | 读取一个分片或等待后续生产、终态。可用 `for await` 消费。 |
| `end(): void`、`discard(): void` | `end()` 让已入队数据读完再结束，`discard()` 丢弃积压并结束读取。提前退出迭代且放弃剩余数据时显式调用 `discard()`。 |
| `fail(reason, { drain? }?): void` | 让后续读取以 `reason` 拒绝，默认直接清空队列。`drain: true` 会先交付已入队值。 |

## 消息规范

一条 WebSocket 文本消息承载一个 JSON 对象。客户端在每条连接上为方法调用分配递增的正十进制字符串 `id`。同一连接的多个调用可以交错传输，同一调用的分片按收到的顺序读取。接收端决定本地排队容量和终态后的处理规则。

| `type` | 方向 | 字段和行为 |
| --- | --- | --- |
| `call` | 客户端到服务端 | `id`、`name`、`mode`、`data?`。省略 `mode` 表示 `Unary`。服务端校验声明的模式。 |
| `chunk` | 双向 | `id`、`data?`，在相应方向为流时传输块。 |
| `input-end` | 客户端到服务端 | `id`，结束上行。队列中已有的输入仍可读取，服务端可继续输出。 |
| `result` | 服务端到客户端 | `id`、`data?`，单响应调用成功结束。 |
| `end` | 服务端到客户端 | `id`，流式响应成功结束。 |
| `error` | 服务端到客户端 | `id` 和 `error: { code, message }`。`code` 是非空字符串，`message` 是字符串。失败并结束该调用。 |
| `cancel` | 客户端到服务端 | `id`，取消该次调用的输入、输出和业务任务。 |
| `event` | 双向 | `name`、`data?`，按事件名称分发的单向通知。 |

服务端默认错误码包括 `METHOD_NOT_FOUND`、`MODE_MISMATCH`、`INVALID_PARAMS`、`REQUEST_BLOCKED`、`PROTOCOL_ERROR` 和 `INTERNAL_ERROR`。应用可以使用 `WebSocketEndpointError` 提供公开错误。客户端本地还会使用 `NOT_OPEN`、`CANCELLED`、`DEADLINE_EXCEEDED` 和 `DISCONNECTED`。连接关闭时，各调用分别结束，重连建立新的调用 ID 空间。 [服务端](../websocket/README.md#命名端点与中间件) · [客户端](../websocket-client/README.md#调用命名端点)

## 编解码示例

```js
import assert from 'node:assert/strict'
import { decodeWebSocketFrame, encodeWebSocketFrame, WebSocketMethodMode } from '@ainess/websocket-shared'

const frame = { type: 'call', id: '1', name: 'generate', mode: WebSocketMethodMode.ServerStream }
assert.equal(decodeWebSocketFrame(encodeWebSocketFrame(frame)).mode, WebSocketMethodMode.ServerStream)
```

下面两个队列共享一个分片的预算。消费首个分片后，另一个队列可复用额度。

```js
import assert from 'node:assert/strict'
import { WebSocketBufferBudget, WebSocketStreamQueue } from '@ainess/websocket-shared'

const budget = new WebSocketBufferBudget(16, 1)
const first = new WebSocketStreamQueue(budget)
const second = new WebSocketStreamQueue(budget)
assert.equal(first.tryPush('first', 5), true)
assert.equal(second.tryPush('second', 6), false)
assert.deepEqual(await first.next(), { value: 'first', done: false })
assert.equal(second.tryPush('second', 6), true)
first.end()
second.discard()
```

根目录运行 `pnpm test`，或执行 `pnpm --filter @ainess/websocket-shared build` 后运行 `node --test packages/websocket-shared/test/*.test.js`。
