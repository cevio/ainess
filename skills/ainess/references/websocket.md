# @ainess/websocket

在 `plugins` 安装 `websocket`，按文件装配时传入 `routes: { directory, prefix?, extensions?, inject? }`。显式注册路由的消费插件声明 `inject: ['websocket']`，调用 `ctx.websocket.route(path, { authorize?, onOpen?, onMessage?, onClose? })`。鉴权在 `101` 前用 `{ accept: true, state }` 传递状态，或用 `{ accept: false, status }` 拒绝。将握手或连接的 `signal` 传给支持取消的下游任务。 [包手册](https://github.com/cevio/ainess/blob/main/packages/websocket/README.md)

将命名方法的 `signal` 传给异步准备工作。调用取消后才交出的响应流会由端点尝试关闭迭代器，跳过分片读取。

定义命名端点时捕获方法、流分片和事件的 Schema 验证函数。取消后发生的独立失败仍会报告。鉴权和原生 `onOpen`、`onMessage` 回调的异常交给 Cordis 日志。已启动的 Schema 验证、命名方法、事件、中间件下游工作和响应流读写或迭代器清理的独立异常交给 `onError`。

连接容量和时限使用整数，显式 `null` 会拒绝启动。方法表、事件表和中间件链可省略，显式 `null` 会在端点声明时报错。

独立模式用主入口的 `websocketListener`，`ctx.websocket.address()` 返回实际地址。它自己绑定端口，宿主提供 Cordis，`ws` 由包提供。挂载模式同时装配 `@ainess/http` 和 `@ainess/websocket/http` 的 `websocketHttp`，然后用 `httpListener` 开启共享端口。业务处理函数可同时服务两个入口。浏览器重连使用独立的客户端包。 [WebSocket 客户端](websocket-client.md)

配置中心用法从 `@ainess/websocket/config-center` 导入 `websocketFromConfig()` 和 `websocketListenerFromConfig()`。在应用挂载 `configCenter()`，分别用 `{ namespace, paths }` 选择服务和监听选项。可用 `use(plugin, overrides)` 提供目录 URL 和其他本地值，本地指定字段优先，普通对象递归合并，数组整体替换，`undefined` 沿用 YAML。有效路由或传输配置变化在现有端口发布，旧连接以 `1001` 收尾。`websocketFromConfig` 的本地 `switchTimeoutMs` 默认 `30_000` 毫秒，候选准备超时后保留活动路由并继续处理排队的最新配置。独立监听地址的候选绑定失败时保留原地址。共用 HTTP 端口时，仍用 `websocketHttp` 搭配 HTTP 入口。 [配置中心示例](https://github.com/cevio/ainess/blob/main/packages/websocket/README.md#从配置中心装配)

## 运行两种入口

只使用一个共享端口时，可直接复制 [HTTP 和 WebSocket 共用端口示例](../samples/http-websocket/README.md)。两种应用配置都把 `websocketHttp` 装进 `plugins`，并在 `entries` 只挂 HTTP 监听器。配置中心版用 `websocketFromConfig()` 读取 WebSocket 路由选项，地址由 HTTP 的 `httpListenerFromConfig()` 管理。

示例需要 `@ainess/framework`、`@ainess/websocket`、`@deepseek-ai/cordis` 和用于挂载演示的 `@ainess/http`。将代码保存为 `echo.mjs`，运行 `node echo.mjs`。它在两个空闲端口使用同一个端点，验证回显和关闭握手。

```js
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { websocket, websocketListener } from '@ainess/websocket'
import { websocketHttp } from '@ainess/websocket/http'

const host = '127.0.0.1'
const app = defineApp({
  plugins: [
    use(http),
    use(websocket),
    use(websocketHttp),
    use({
      inject: ['websocket'],
      apply(ctx) {
        ctx.websocket.route('/ws/echo', {
          onMessage: (connection, message) => connection.send(message),
        })
      },
    }),
  ],
  entries: [
    use(httpListener, { host, port: 0 }),
    use(websocketListener, { host, port: 0 }),
  ],
})

const running = await app.start()
const closed = []
try {
  for (const address of [running.ctx.http.address(), running.ctx.websocket.address()]) {
    assert.ok(address)
    const client = new WebSocket(`ws://${host}:${address.port}/ws/echo`)
    const signal = AbortSignal.timeout(5_000)
    await once(client, 'open', { signal })
    closed.push(once(client, 'close', { signal }))
    const reply = once(client, 'message', { signal })
    client.send('hello')
    assert.equal((await reply)[0].data, 'hello')
  }
} finally {
  await running.stop()
  for (const [event] of await Promise.all(closed)) assert.equal(event.code, 1001)
}
```

只使用独立入口时，在 `plugins` 保留 `websocket` 和业务路由注册，在 `entries` 保留 `websocketListener`。将业务 WebSocket 与 Next.js 共用端口时，把 `prepare: httpNext(...)` 交给 `httpListener`。Framework 的 `running.stop()` 先清理入口再卸载应用。直接使用 Cordis 时，先等待各入口的 `Fiber.dispose()`，再释放根 Fiber。撤销路由会取消在途握手并关闭它在两个入口上的连接。 [Next.js](http-next.md) · [框架生命周期](framework.md)

## 按文件装配命名端点

服务的 `named` 选项为命名端点配置独立的每连接预算。`maxPayload` 默认 4 MiB，`maxBufferedBytes` 默认 8 MiB，`maxQueuedMessages` 默认 4096 条，`maxConcurrentCalls` 默认 128 个。事件和上行分片共用入站队列预算。消息或积压超限时分别以 `1009` 或 `1013` 关闭，超过调用预算时以 `RESOURCE_EXHAUSTED` 拒绝该调用。 [命名端点容量](https://github.com/cevio/ainess/blob/main/packages/websocket/README.md#命名端点与中间件)

安装 `@ainess/websocket`、`@ainess/websocket-client` 和宿主的 `@deepseek-ai/cordis`。创建 `ws/echo.ws.mjs`。编写 TypeScript 时可用 `ws/echo.ws.ts`，并在应用配置中指向编译产物目录。

```js
import { defineWebSocketEndpoint, defineWebSocketMethod, WebSocketEndpointError, WebSocketMethodMode } from '@ainess/websocket'

/** @type {import('@standard-schema/spec').StandardSchemaV1<unknown, number>} */
const numberSchema = {
  '~standard': {
    version: 1,
    vendor: 'example',
    validate: value => typeof value === 'number' ? { value } : { issues: [{ message: 'Expected a number' }] },
  },
}

export default () => defineWebSocketEndpoint({
  middlewares: [async ({ kind, name }, next) => {
    if (kind === 'method' && name === 'admin') throw new WebSocketEndpointError('FORBIDDEN')
    await next()
  }],
  methods: {
    echo: { handle: data => data },
    admin: { handle: () => ({ ok: true }) },
    sum: defineWebSocketMethod({
      mode: WebSocketMethodMode.ClientStream,
      inputSchema: numberSchema,
      async handle(_data, { input }) {
        let total = 0
        for await (const value of input) total += value
        return total
      },
    }),
  },
  events: {
    typing: { handle: (data, { emit }) => emit('typing.changed', data) },
  },
})
```

保存下面的 `demo.mjs`，运行 `node demo.mjs`。装配和原生监听完成后，对同一条连接发起单次调用、上传流并发送事件，同时检查中间件拦截。上传方法可以提前返回，服务端在发送结果前释放上行队列，客户端收到结果后结束上传。

```js
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { websocket, websocketListener } from '@ainess/websocket'
import { connectWebSocketEndpoint } from '@ainess/websocket-client'

const app = new Context()
try {
  await app.plugin(websocket, {
    routes: { directory: new URL('./ws/', import.meta.url), prefix: '/ws' },
  }).await()
  const listener = await app.plugin(websocketListener, { host: '127.0.0.1', port: 0 }).await()
  try {
    const address = app.websocket.address()
    assert.ok(address)
    const events = new EventEmitter()
    const signal = AbortSignal.timeout(5_000)
    const ready = once(events, 'open', { signal })
    const client = connectWebSocketEndpoint(`ws://127.0.0.1:${address.port}/ws/echo`, {
      signal,
      onOpen() { events.emit('open') },
    })
    try {
      await ready
      const reply = await client.call('echo', { text: 'hello' })
      assert.deepEqual(reply, { text: 'hello' })
      await assert.rejects(client.call('admin'), { code: 'FORBIDDEN' })
      assert.equal(await client.call('sum', undefined, {
        async *input() {
          yield 2
          yield 3
        },
      }), 5)
      const event = once(events, 'typing', { signal })
      const unsubscribe = client.on('typing.changed', data => { events.emit('typing', data) })
      client.emit('typing', { active: true })
      assert.deepEqual(await event, [{ active: true }])
      unsubscribe()
    } finally {
      client.close()
    }
  } finally {
    await listener.dispose()
  }
} finally {
  await app.fiber.dispose()
}
```

Loader 使用静态路径段和 `index` 生成 URL 编码的路径，并省略分组目录。重复路径在导入前报错，工厂必须同步返回，注册失败撤回本批路由。`websocket` 等 `routes.inject` 所需服务及路由就绪后公开服务。按需独立挂载时可从 `@ainess/websocket/loader` 导入 `websocketRoutes()`，也可在当前 Cordis 作用域直接调用 `loadWebSocketRoutes(ctx, options)`。启动期间更新配置触发重启时，结束对旧模块导入的等待，跳过旧批次剩余导入和注册。 [目录装配契约](https://github.com/cevio/ainess/blob/main/packages/websocket/README.md#按目录装配)

目录插件和手动装配共用 `ctx.websocket.route()`。同一 Node.js 运行环境中的同版本安装可组合服务、端点定义、目录插件以及独立和共享监听入口。

方法和事件显式指定具体的 Schema 泛型时，都要传入对应的运行时 Schema。事件处理器接收校验后的数据，省略 Schema 时接收 `unknown` 类型的原始数据。

中间件在本次执行完成前可调用一次 `next()`。分发器等待已启动的下游并传播未处理的异常。事件按接收顺序处理，中间件抛错时也会等待当前事件已启动的下游结束。中间件可以用 `await next()` 捕获下游异常，通过带非空字符串错误码的 `WebSocketEndpointError` 指定公开错误。命名帧与模式由公共包维护。 [公共协议](websocket-shared.md)
