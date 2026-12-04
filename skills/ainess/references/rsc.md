# @ainess/rsc

应用通过 `RscRenderer` 调用 `{ moduleId, buildId, entryId }` 指定的渲染入口，结果包含二进制 `flight` 流和 `close()`。用 [`@ainess/rsc-build`](rsc-build.md) 构建命名 React 入口。客户端引用按模块和构建版本解析，独立构建可以由同一宿主组合。 [运行时手册](https://github.com/cevio/ainess/blob/main/packages/rsc/README.md)

在同一个 `@ainess/rsc` 模块实例装配不可变产物时，可用 `openRscArtifact(directory)` 一次验件，将句柄传给 `startRscArtifactWorker()` 和 `getRscBuildAssets(artifact, assetBase)`。后者返回浏览器入口、SSR 索引和有序样式 URL。`isVerifiedRscArtifact(value)` 可检查此模块实例能否复用句柄。跨实例的接收方用 `openRscArtifact(directory)` 重新验件，自定义 Worker 入口也可用 `loadRscRenderer(directory)` 独立验件。

清单资源路径使用可按 Unicode 逐段做 URL 编码的相对路径。

## 用 HTTP 和 Worker 提供 Flight

先运行 [构建示例](rsc-build.md#构建一个命名入口)，再为应用提供 `@ainess/framework`、`@ainess/http` 和 `@deepseek-ai/cordis`。保存 `worker.mjs` 作为 Worker 的入口。

```js
import { workerData } from 'node:worker_threads'
import { loadRscRenderer } from '@ainess/rsc/modules'
import { serveRscWorker } from '@ainess/rsc/worker'

const renderer = await loadRscRenderer(workerData.directory)
serveRscWorker(renderer, { functions: renderer.functions })
```

将下例保存为同目录的 `flight-http.mjs`，运行 `NODE_ENV=production node flight-http.mjs`。

```js
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { verifyRscArtifact } from '@ainess/rsc/artifact'
import { createRscAssetHandler, createRscFlightHandler } from '@ainess/rsc/http'
import { startRscWorker } from '@ainess/rsc/worker'

const directory = fileURLToPath(new URL('./artifacts/first/', import.meta.url))
const app = defineApp({
  plugins: {
    http: use(http),
    catalog: use({
      inject: ['http'],
      /** @param {import('@deepseek-ai/cordis').Context} ctx */
      async apply(ctx) {
        const manifest = await verifyRscArtifact(directory)
        const { moduleId, buildId } = manifest
        await ctx.effect(async () => {
          const worker = await startRscWorker(new URL('./worker.mjs', import.meta.url), {
            workerData: { directory },
          })
          try {
            ctx.http.route('GET', '/catalog.flight', createRscFlightHandler(worker, () => ({
              target: { moduleId, buildId, entryId: 'listing' },
              input: { title: 'Catalog' },
              context: null,
            })))
            ctx.http.route('GET', `/assets/${moduleId}/${buildId}/*`, createRscAssetHandler(directory, manifest))
            return () => worker.close()
          } catch (error) {
            await worker.close()
            throw error
          }
        })
      },
    }),
  },
  entries: { web: use(httpListener, { host: '127.0.0.1', port: 0 }) },
})

const running = await app.start()
try {
  const address = running.ctx.http.address()
  assert.ok(address)
  const response = await fetch(`http://127.0.0.1:${address.port}/catalog.flight`)
  assert.match(response.headers.get('content-type') ?? '', /^text\/x-component/)
  assert.match(await response.text(), /Catalog/)
} finally {
  await running.stop()
}
```

示例在 HTTP 监听就绪后发起 Flight 请求，检查实际响应并释放监听和 Worker。HTTP 启动时校验公开资源所用构建，Worker 启动时验证并加载自己的服务端入口。Worker 默认使用 `--conditions=react-server`，路由与输入由 HTTP 宿主选择。浏览器断开会把取消信号传给渲染器。服务端组件可用 `getRscRenderContext()` 读取本次请求的上下文和信号。资源路由使用包含构建身份的路径，只提供清单标记公开的文件。清单 `styles` 声明的文件按 `text/css` 提供。 [HTTP 装配](http.md) · [框架生命周期](framework.md)

## 用 HTTP 接入 Server Functions

按表单示例运行 `NODE_ENV=production node build.mjs second` 后，用 `artifacts/second` 作为上例的 `directory`。沿用同一个 Worker 入口和 Fiber 清理。HTTP 宿主启动 Worker 后，用以下函数注册调用路由。示例接收应用批准的公开来源和该版本的清单，动作对该来源匿名开放。需要身份或权限的动作在 `authorize` 中校验应用会话及目标访问权限，再把需要的用户信息传给服务端。 [表单构建示例](rsc-build.md#从组件传递-server-functions)

HTTP 跳过首字节前的空 Flight 块，在发送首个字节前将已定义的函数参数错误映射为 400，构建或函数不可用映射为 404。`createRscFunctionHandler()` 可接收宿主的 `signal`，与请求断开共同控制函数调用及结果流。取消会结束未完成的 HTTP 上传并中断已开始的 Flight 响应。与取消并发发生的独立错误仍沿用宿主错误处理。HTTP、Worker 和 Micro 的派发适配器也识别另一份 `@ainess/rsc` 安装的提供方报告的已定义错误。读取与清理均失败时，Worker 和 Micro 等待清理后通过流报告读取错误。Worker 的 `close()` 可报告清理错误。

```js
import { createRscFunctionHandler } from '@ainess/rsc/http'

/**
 * @param {import('@ainess/http').HttpService} http
 * @param {import('@ainess/rsc').RscFunctionInvoker} functions
 * @param {import('@ainess/rsc/manifest').RscManifest} manifest
 * @param {string} origin
 */
export function mountActions(http, functions, manifest, origin) {
  const allowed = new Set(manifest.functions)
  http.route('POST', '/catalog/actions', createRscFunctionHandler(functions, {
    authorize(request, target) {
      if (request.get('origin') !== origin) request.throw(403)
      if (target.moduleId !== manifest.moduleId || target.buildId !== manifest.buildId || !allowed.has(target.functionId)) {
        request.throw(404)
      }
      return null
    },
  }))
}
```

将下面的解码器用于宿主页的水合入口。`loadModule` 来自 `createRscClientModuleLoader()`。先解码首次渲染的 Flight，再把结果交给 `hydrateRoot()`。水合后，表单会将 React 原生参数提交到同一调用路径。解码器默认使用 `production` 模式，与本例的构建和启动命令对应。开发模式的提供方需要 `mode: 'development'`。

```js
import { createRscBrowserDecoder, createRscHttpFunctionTransport } from '@ainess/rsc/flight/browser'

/** @param {import('@ainess/rsc/flight/browser').RscClientModuleLoader} loadModule */
export function prepareDecode(loadModule) {
  return createRscBrowserDecoder(loadModule, {
    functions: { request: createRscHttpFunctionTransport('/catalog/actions') },
  })
}
```

切换远程提供方时，通过 `createRscFunctionRpcMethod(invoker)` 注册函数调用，调用端使用 `createMicroRscFunctionInvoker(client, { service })` 取得同样的调用器。默认 RPC 方法 `rsc.invoke` 双向流式传输参数和结果。参数在 React 解码前受 HTTP 包体限制，默认 64 KiB。消费响应时函数才开始执行。取消会通过同一个调用传播给提供方，应用自行管理已提交的写入。 [完整浏览器集成](https://github.com/cevio/ainess/blob/main/packages/rsc-build/test/browser.integration.js)

HTTP 请求断开或宿主取消时，处理器结束对授权结果、开流和首个有效 Flight 字节的等待，并关闭迟到的流。应用回调和提供方通过各自持有的信号停止仍在执行的工作。浏览器内置 HTTP 传输在等待响应时以原信号原因结束取消的调用，并释放迟到的响应体。

自行编写 Node 宿主时，在装配阶段调用 `@ainess/rsc/html` 的 `prepareRscHtmlScripts({ maxDeferredScriptBytes }?)`。返回值的 `createOrderTransform()` 对整份 HTML 后置脚本，`createCollector(placeholder)` 将片段正文作为 `markup` 流输出，结束后可从 `scripts` 取得有序的完整脚本标签。对需要 React 水合的子树，可用 `createRscHtmlScriptMarkers()` 在原位置与尾部配对，并在水合前调用 `@ainess/rsc/html/browser` 的 `restoreRscHtmlScripts(element, signal?)` 恢复已解析节点。等待解析完成时支持取消，并保留原信号原因。

装配时省略 `maxDeferredScriptBytes` 采用 4 MiB，传入的值须为正安全整数。每次调用装配后的工厂会创建新的转换器，独立计量当前流的脚本。

自行将多个 Flight 渲染放入同一页面时，给每次 `render()` 传页面内唯一且稳定的 `identifierPrefix`，使服务端组件的 React `useId()` 各有自己的前缀。独立 HTTP 宿主和 Next 区块已为调用方分配。

## 使用远程渲染或 SSR

- 远程提供方在 React Server Components 环境调用 `loadRscRenderer()`，将 `createRscRpcMethod(renderer)` 返回的方法交给 `RpcServer`。传入 `{ signal }` 可以取消等待入口导入。Node 会继续执行已开始的模块求值，模块管理自己在顶层创建的资源。监听就绪后向 Registry 登记服务。调用方执行 `createMicroRscRenderer(client, { service })`，将结果传给同一个 `createRscFlightHandler()`。默认 RPC 方法名是 `rsc.render`。请求的输入和上下文使用有限大小的 JSON，Flight 使用现有二进制 RPC 流。提供方负责撤销登记、排空和关闭 RPC，调用方管理 Micro 和 Registry 连接。 [Micro 装配](micro.md#通过-micro-调用已登记服务)
- SSR 宿主用 `loadRscSsrBuild(directory)` 加载经过校验的私有客户端索引。将应用批准的构建交给 `createRscClientModuleLoader()`，再由 `createRscSsrDecoder(loadModule)` 解码流。浏览器使用 `createRscBrowserDecoder(loadModule, { mode }?)` 和对应的公开客户端索引。SSR 解码器在根模型失败时销毁仍在读取的 Node 流。根模型成功时继续读取后续区块。浏览器解码器在读取结束时释放字节流，在根模型解码失败时取消仍在传输的响应。SSR 及浏览器的组件各自解析到宿主共用的 React，开发或生产解码模式须匹配提供方。宿主先输出 HTML 正文，再在 `</body>` 前依次附上 import map、内联 Flight 数据和水合入口。
- 同一 Flight 结果单次消费。提前停止或放弃读取时，调用 `close()` 释放该次渲染。直接使用 `startRscWorker()` 时也要关闭 Worker。打开渲染或读取 Flight 时发生的构建不匹配和入口缺失错误，Micro 适配均映射为 `NOT_FOUND`。 [完整浏览器集成](https://github.com/cevio/ainess/blob/main/packages/rsc-build/test/browser.integration.js)
