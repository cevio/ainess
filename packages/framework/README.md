# @ainess/framework

用 `defineApp()` 装配一个 Cordis 应用。数据库、注册器和路由放在 `plugins`，应用内服务可通过 `defineService()` 从目录装配，监听器等入口放在 `entries`。宿主应用依赖 `@ainess/framework` 和兼容的 `@deepseek-ai/cordis`。框架通过 `@ainess/loader` 发现定义，通过 `@ainess/runtime` 复用取消等待和启动时限检查。下例还使用 [`@ainess/http`](../http/README.md)。

## 快速开始

在应用根目录保存 `ainess.config.mjs`。这里先注册路由，再在 `127.0.0.1:3000` 开始接收请求。

```js
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'

export default defineApp({
  plugins: [
    use(http),
    use({
      name: 'health',
      inject: ['http'],
      apply(ctx) {
        ctx.http.route('GET', '/health', (request) => {
          request.body = { ok: true }
        })
      },
    }),
  ],
  entries: [
    use(httpListener, { host: '127.0.0.1', port: 3000 }),
  ],
})
```

将以下内容保存为 `check.mjs`，运行 `node check.mjs` 应输出 `{ ok: true }`。程序通过公开接口控制应用启动和清理。

```js
import app from './ainess.config.mjs'

const running = await app.start()
try {
  const response = await fetch('http://127.0.0.1:3000/health', { signal: AbortSignal.timeout(5_000) })
  console.log(await response.json())
} finally {
  await running.stop()
}
```

安装 [@ainess/app-start](../app-start/README.md) 后可运行 `pnpm exec ainess-start`。完整 [@ainess/cli](../cli/README.md) 也提供 `ainess start`。

### 选择配置来源

- 使用固定参数时，在静态 `AppConfig` 或配置工厂里直接把选项交给 `use(plugin, options)`，例如上面的 `use(httpListener, { host: '127.0.0.1', port: 3000 })`。
- 使用配置中心时，在 `plugins` 里装配 `configCenter()`，并使用对应包的配置适配器。框架负责装配、等待就绪和停机，配置读取、合并与运行中切换由配置客户端和各适配器负责。目录服务也可以用客户端的 `subscribeConfig()` 读取配置。 [HTTP 固定参数和配置中心示例](../http/README.md#应用装配) · [服务订阅示例](../config-center-client/README.md#在服务中声明订阅)

例如，在配置中心的 `http.config.yaml` 中设置 `listener: { port: 3000 }`。应用通过 `namespace: 'http'` 和 `paths: [['listener']]` 选择监听器参数。以下配置从本地补充 `host`，代码中填写的值优先。

```js
import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { http } from '@ainess/http'
import { httpListenerFromConfig } from '@ainess/http/config-center'

export default defineApp({
  plugins: [
    use(configCenter({ address: { host: '127.0.0.1', port: 9910 } })),
    use(http),
  ],
  entries: [
    use(httpListenerFromConfig({ namespace: 'http', paths: [['listener']] }), { host: '127.0.0.1' }),
  ],
})
```

配置中心就绪后可用 `ainess-start` 启动。更改 YAML 的 `listener.port` 会由 HTTP 适配器绑定新端口，绑定失败时保留原入口。 [配置中心启动](../config-center-server/README.md#启动) · [HTTP 的配置切换](../http/README.md#应用装配)

在同一监听器上提供 API 和 Next.js 页面时，在 `plugins` 中通过 `http.controllers` 加载 Controller，将 `httpNext()` 传给 `httpListener` 的 `prepare`。使用 `routing: 'koa-first'` 时，未命中的请求可交给 Next.js。使用 TypeORM 或 Redis 的应用可在 `plugins` 安装对应插件，Framework 会等待它们就绪再启动入口。 [共享监听器](../http-next/README.md#选项与分流) · [TypeORM](../typeorm/README.md) · [Redis](../ioredis/README.md)

`plugins` 中的 `micro` 通过 `registry.listen: true` 启动本地 Registry 并建立服务发现连接，通过 `controllers` 从 `rpc/` 加载方法，通过 `services` 声明服务 ID `demo`。`entries` 中的 `microListener` 绑定 `127.0.0.1:3001` 后向 Registry 登记。Framework 等登记确认后完成 `app.start()`。 [Micro 配置与 RPC 方法](../micro/README.md#快速开始)

Micro 客户端使用 `ctx.registryClient.discovery`。启动后可调用 `running.ctx.micro.request('demo', 'demo.echo', new TextEncoder().encode('hello'))`，由 Registry 返回业务地址，Micro 直连该地址发起 RPC。停机时先注销登记，再关闭业务监听和 Registry 控制连接。 [登记、发现与清理](../../skills/ainess/references/micro.md#通过-micro-调用已登记服务)

`plugins` 中的 `websocket` 通过 `routes` 加载 `ws/echo.ws.mjs`，`entries` 中的 `websocketListener` 绑定 `127.0.0.1:3002`。客户端可连接 `ws://127.0.0.1:3002/ws/echo` 并收发回显消息。 [应用配置与回显端点](../websocket/README.md#按目录装配)

### 在同一端口接入 RSC

构建 RSC 发布目录后，在 `plugins` 中用 `rscClient({ directory })` 装配 Controller、浏览器资源和渲染 Worker。构建和启动使用相同的 `NODE_ENV` 模式，重新发布时使用新目录。 [RSC 构建](../rsc-client/README.md#构建) · [应用配置](../rsc-client/README.md#启动)

为现有 Next 监听入口设置 `prepare: httpNext({ dir, routing: 'koa-first' })`，其中 `dir` 是 Next 应用目录。使用此模式时省略 `apiPrefix`。RSC Controller 和 HTTP API 由 Ainess 处理，Next 接收未命中的请求。停机时先排空 HTTP 入口，再释放 RSC 插件持有的渲染资源。 [Next 应用与 HTTP 入口](../http-next/README.md#快速开始)

开发态可从应用目录运行 `NODE_ENV=development pnpm exec ainess-start`，构建 RSC 时也使用此模式。向命令进程发送 `SIGINT` 或 `SIGTERM` 后，它会等待入口与插件清理，再结束进程。Next.js 开发态重启在新进程中进行。 [Next.js 开发与生产](../http-next/README.md#开发与生产)

## 按目录装配服务

在应用的 `src/services/clock.service.mjs` 默认导出一个服务定义。

```js
import { defineService } from '@ainess/framework'

export default defineService('clock', {
  setup() {
    return { now: () => Date.now() }
  },
})
```

在项目根目录保存以下内容为 `check-clock.mjs`，运行 `node check-clock.mjs`。

```js
import { defineApp, defineService } from '@ainess/framework'

const timestamps = defineService('timestamps', {
  inject: ['clock'],
  setup({ clock }) {
    return { now: () => new Date(clock.now()).toISOString() }
  },
})

const running = await defineApp({ plugins: [timestamps] }).start()
try {
  console.log(running.ctx.timestamps.now())
} finally {
  await running.stop()
}
```

`defineService(name, { inject?, setup })` 产生 `ServiceDefinition<Name, Api>`，可以作为 `PluginEntry` 显式装配，也可以由框架发现。TypeScript 提供者可用 `readonly clock: InferService<typeof clock>` 扩展 `@deepseek-ai/cordis` 的 `Context`，消费服务可在 `inject: ['clock']` 中声明它并获得方法类型。

| 参数 | 契约 |
| --- | --- |
| `name` | 发布 API 的 Cordis 服务键。定义时拒绝空白名、`then`、`prototype`、以下划线开头的名称、标准整数字符串和 Context 原型已有的名称。装配时也检查根 Context 自有属性。 |
| `inject?` | 所需服务名的只读数组，默认空数组。每项必须是非空字符串，数组须连续。框架等待声明的服务就绪后执行 `setup`。 |
| `setup(ctx, { signal })` | `ctx` 的类型提供声明的注入以及 `effect`、`logger`。回调返回 API 对象、函数或其 Promise。声明无效或返回其他值时抛出 `TypeError`。成功返回后，API 才以 `name` 发布。 |

通过 `ctx.effect()` 登记自己创建的资源。初始化期间将 `signal` 交给可取消 I/O。取消、卸载或依赖切换会中止本次初始化，过时的结果不会发布。Framework 等待已开始的初始化和资源清理结束。服务订阅远端配置时，可在定义里使用客户端的 `subscribeConfig()`。 [Config Center 接入](../config-center-client/README.md#在服务中声明订阅)

框架在每次启动时，从工作目录解析默认的 `src/services`。默认目录缺失时视为空。也可用 `services` 指定目录，显式目录缺失或读取失败时启动报错。`services: false` 关闭发现。Loader 递归匹配 `*.service.js`、`*.service.mjs`、`*.service.ts` 和 `*.service.mts`。它包含隐藏目录、跳过目录内的符号链接，按相对路径导入并校验默认导出。目录里的同名定义会报告两个文件出处。模块顶层用于声明，连接和其他资源在 `setup()` 中创建。 [扫描规则](../loader/README.md#扫描与导入)

上面的 `clock` 定义也可保存为 `clock.service.js`，其所在包须声明 `"type": "module"`。在支持 TypeScript 模块导入的宿主中，同一个定义可保存为 ES 模块的 `clock.service.ts` 或 `clock.service.mts`。在扫描目录中选用一种后缀保存该定义。

源码需要宿主支持相应的模块导入。编译应用时，将服务目录纳入服务端编译，并在同目录层级的配置中使用 `services: new URL('./services/', import.meta.url)` 指向该次发布里的服务。 [生成项目的发布目录](../create/README.md#多选装配)

## 配置工厂

配置可以由同步或异步函数返回。同步函数适合在每次启动时重新读取环境变量。异步函数可以先读取配置文件，再返回插件和入口的配置。

在应用目录创建内容为 `3000` 的 `port.txt`。以下配置可保存为 `ainess.config.mjs`，通过 `ainess-start` 启动。

```js
import { readFile } from 'node:fs/promises'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'

export default defineApp(async ({ signal }) => {
  const port = Number(await readFile(new URL('./port.txt', import.meta.url), { encoding: 'utf8', signal }))
  return {
    plugins: [use(http)],
    entries: [use(httpListener, { host: '127.0.0.1', port })],
  }
})
```

`start({ signal })` 在调用时执行工厂一次，接收该次启动的可选 `signal`。异步工厂会等待结果返回，再按现有规则校验配置。工厂抛错或返回非法值会让 `start()` 拒绝。启动中止会取消等待并丢弃随后返回的配置。将 `signal` 传给工厂内的 I/O 可以同时取消该操作。工厂返回的 `startupTimeoutMs` 从配置校验通过后开始计时，覆盖目录发现和应用装配。需要为配置准备和装配设置同一个期限时，可以调用 `app.start({ signal: AbortSignal.timeout(5_000) })`。

## 插件与入口的启动顺序

`plugins` 和 `entries` 接受只读数组，可用于静态配置和同步、异步配置工厂。每项接受 `use()` 或其他 `PluginEntry`，也可设为 `false` 跳过。省略字段时视为空组。

- `plugins` 与目录发现的服务同组挂载。Cordis 通过 `inject` 解析组内依赖。前置插件和目录服务全部就绪后才挂载入口。
- `entries` 按下标挂载。等当前 Fiber 就绪后才挂载下一项。入口之间有依赖时，把提供者排在消费者前面。任一项失败、超时或启动取消时停止挂载，共用本次启动的期限与取消信号。

## 公开接口

从 `@ainess/framework` 导入以下接口和类型。

| 接口 | 契约 |
| --- | --- |
| `defineApp(config: AppConfig \| AppConfigFactory): AppDefinition` | 返回可启动的定义。对象参数在定义时检查，工厂返回的配置在每次启动时检查。 |
| `AppConfigFactory`、`AppStartOptions` | 工厂接收只读的启动选项，返回 `AppConfig` 或 `PromiseLike<AppConfig>`。启动选项可传 `signal`。 |
| `use(plugin, options?)` | 将原生 `Context.plugin()` 的参数转成 `PluginEntry`，保留配置类型推导并读取 `plugin.name` 用于启动诊断。 |
| `defineService(name, options)` | 由服务模块调用，返回带 `name` 和 `mount(ctx)` 的 `ServiceDefinition<Name, Api>`，可传给 `plugins` 或作为目录模块默认导出。`DefineServiceOptions` 包含 `inject?` 和 `setup`。`InferService<Definition>` 推导 `setup` 返回的 API。 |
| `PluginEntry` | `mount(ctx): Fiber` 把插件挂载到传入的 Context，可用 `name` 指定诊断显示名。框架准备装配计划时读取并保留 `mount` 和它的接收者。自定义安装项每次须返回该 Context 下新挂载的直接子 Fiber。 |
| `AppDefinition.start({ signal }?)` | 等待应用就绪，返回 `Promise<RunningApp>`。`signal` 可取消启动。 |
| `RunningApp` | `ctx` 是本次运行的根 Context，`stop(): Promise<void>` 等待入口和根作用域清理。 |

`AppConfig` 接受以下可选字段。

| 字段 | 用法 |
| --- | --- |
| `plugins` | 前置插件数组。与目录服务同组挂载，等待整组激活。 |
| `services` | 目录路径、`file:` URL 或 `false`。相对字符串基于工作目录，默认 `src/services`，`false` 关闭目录发现。 |
| `entries` | 入口插件数组。前置插件就绪后逐项挂载，所有入口就绪后 `start()` 返回。 |
| `startupTimeoutMs` | 可选的启动期限，单位毫秒，接受 `1` 到 `2_147_483_647` 的整数，按单调时钟覆盖服务目录发现、插件装配和入口启动。省略时持续等待就绪。 |

静态配置在调用 `defineApp()` 时固定各安装项的 `mount` 方法。需要按次启动选择安装项时，用配置工厂生成它们。未知配置字段、非数组的 `plugins` 或 `entries`、空槽及无效安装项会在校验阶段抛出 `TypeError`。跳过安装项请显式写 `false`。

## 就绪、失败与停止

- 每次 `start()` 都创建独立根 Context，同一份定义可以重新启动。固定端口和外部资源由对应插件管理，重复启动前需处理这些资源的占用。
- 挂载失败、启动失败、启动期间卸载和超时诊断都包含相关安装项的位置。插件有名字时显示为 `http-listener (entries[0])`，匿名项直接显示位置。跳过的项保留原下标。同名插件可按位置区分。挂载和启动的原始错误保存在 `cause`。超时列出尚未就绪的安装项和可识别的缺失依赖，若已挂载项都已就绪则保留最近挂载项的位置。
- 应用同时检查 Cordis 的启动任务和 Fiber 的激活状态。同步插件返回控制权后，框架在继续挂载或报告就绪前检查期限。`start({ signal })` 使用信号原因拒绝已取消的启动，启动成功后的关闭用 `stop()`。
- 入口共享一个清理作用域，入口插件拥有接收及排空工作的逻辑。停止或启动失败时，应用先等待入口清理，再释放根 Context。启动超时开始回收，最终返回仍需等待清理。启动错误与 Fiber 卸载传出的错误同时出现时，`start()` 返回包含两者的 `AggregateError`。Cordis 在卸载内部捕获的清理错误通过日志服务记录，程序入口可查看 `running.ctx.logger.buffer`。
- 同一 `RunningApp` 的每次 `stop()` 调用都返回同一个清理 Promise，包括在 Cordis 卸载通知中发起的调用。把连接、定时器和其他外部资源归还给创建它们的插件，用 `ctx.effect()` 注册清理。入口的排空过程可继续使用前置插件提供的数据库等服务。 [Cordis 生命周期](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cordis-tutorial/02-lifecycle-and-effects.md)

## 验证

在仓库根目录运行 `pnpm test`，或执行 `pnpm --filter @ainess/framework... run build` 后运行 `node --test packages/framework/test/*.test.js`。测试覆盖目录扫描、配置工厂、同组注入、入口顺序、数组校验、启动诊断、取消与回滚。类型用例随根测试检查。 [装配测试](test/framework.test.js) · [目录服务测试](test/services.test.js) · [类型用例](test/types.ts)
