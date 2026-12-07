# @ainess/rsc

以命名入口运行 React Server Components。应用选择入口、输入、授权和部署方式。一个 `RscRenderer` 可以在应用自己的 React Server Components 环境中运行，也可以通过 Worker 或现有 Micro 客户端调用。

## 配置

应用直接把产物目录、资源 URL、Worker 或 Micro 客户端传给下面的入口。需要远端配置时，在应用装配层订阅并解析配置，再调用这些入口。Controller 网站可用 `rscClientFromConfig()` 更新站点文档元数据。 [配置中心客户端](../config-center-client/README.md) · [网站配置示例](../rsc-client/README.md#从配置中心更新文档元数据)

## 公开入口

| 入口 | 用法 |
| --- | --- |
| `@ainess/rsc` | `createRscRenderer({ manifest, render })` 将应用的渲染函数绑定到已装载的构建和入口集合。`RscFunctionInvoker` 定义函数调用契约。`formatRscFunctionReference()` 与 `parseRscFunctionReference()` 处理构建限定的函数引用。 |
| `@ainess/rsc/manifest` | `isRscIdentifier(value)` 判断标识是否合法。标识长 1–128 个字符，由 ASCII 字母、数字、点、下划线和连字符组成，首字符须为字母或数字。`parseRscManifest(value)` 解析并冻结清单。`assertRscCompatibility(actual, expected)` 检查 Flight 格式及 React、React DOM、Flight 库的精确版本。`RSC_MANIFEST` 和 `RSC_FLIGHT_RUNTIME` 是已支持的清单文件名和运行时组合。 |
| `@ainess/rsc/artifact` | `openRscArtifact(directory, { signal }?)` 逐文件校验清单、大小及 SHA-256，返回冻结的 `VerifiedRscArtifact`，含规范化 `root` 与 `manifest`。`isVerifiedRscArtifact(value)` 判断句柄是否由当前模块实例生成。独立验件 `verifyRscArtifact(directory, { signal }?)` 返回清单。 |
| `@ainess/rsc/modules` | `loadRscRenderer(directory, { signal }?)` 验证产物并导入服务端入口，返回渲染器、`manifest` 和可选的 `functions` 调用器。`loadRscSsrBuild(directory, { signal }?)` 返回经过校验的 SSR 引用加载配置，纯服务端构建可能返回 `undefined`。`getRscBuildAssets(artifact, assetBase)` 校验运行时兼容性，按宿主提供的资源基址生成可选 `ssrBuild`、可选 `browserBuild` 和有序 `styles` URL。 |
| `@ainess/rsc/worker` | `startRscWorker(entry, options?)` 等待 Worker 就绪并返回 `render()`、`close()` 和可选的 `functions`。自定义 Worker 入口调用 `serveRscWorker(renderer, { dispose?, functions? })`。`startRscArtifactWorker(artifact, { signal?, execArgv?, shutdownTimeoutMs? }?)` 接收同一包实例的已验证句柄，启动独立的 React Server Component Worker，返回同一组接口。 |
| `@ainess/rsc/http` | `createRscFlightHandler(renderer, resolveRequest)` 接收渲染请求。`createRscFunctionHandler(invoker, options: RscFunctionHandlerOptions)` 接收函数调用。`createRscAssetHandler(directory, manifest)` 读取已验证构建中的公开文件。三者都返回可传给 `ctx.http.route()` 的 `HttpRouteMiddleware`。 |
| `@ainess/rsc/html` | `prepareRscHtmlScripts({ maxDeferredScriptBytes? }?)` 校验并保存预算。返回的 `createOrderTransform({ preserveScriptPositions? }?)` 为完整文档后置脚本，`createCollector(placeholder)` 提供片段正文流和脚本数组。`createRscHtmlScriptMarkers()` 为片段生成配对的位置标记。 |
| `@ainess/rsc/html/browser` | `await restoreRscHtmlScripts(element, signal?)` 在水合前将标记对应的原始脚本节点还原到指定元素内。 |
| `@ainess/rsc/micro` | `createMicroRscRenderer(client, options)` 和 `createMicroRscFunctionInvoker(client, options)` 使用现有 Micro 客户端的 `stream()`，返回渲染器和函数调用器。提供端用 `createRscRpcMethod(renderer, { method }?)` 注册服务端流方法，用 `createRscFunctionRpcMethod(invoker, { method }?)` 注册双向流方法。 |
| `@ainess/rsc/flight/server` | `renderRscFlight(model, { moduleId, buildId, context?, identifierPrefix?, signal?, onError? })` 逐块生成 React Flight 字节。`getRscRenderContext()` 返回本次 `{ context, signal }`，请求作用域外返回 `undefined`。构建器通过 `registerClientReference(proxy, referenceId, exportName)` 取得客户端引用，`registerRscServerReference(implementation, target)` 取得服务端函数引用。用 `createRscFlightFunctionInvoker({ manifest, functions, onError? })` 将函数 ID 到实现的映射组装成调用器。 |
| `@ainess/rsc/flight/ssr` | `createRscSsrDecoder(loadModule)` 返回 `(flight: AsyncIterable<Uint8Array>) => PromiseLike<ReactNode>`，供普通 Node React 环境渲染。 |
| `@ainess/rsc/flight/browser` | `createRscBrowserDecoder(loadModule, { mode?, functions? }?)` 返回 `(flight: ReadableStream<Uint8Array>) => PromiseLike<ReactNode>`。`mode` 默认 `production`，需与提供方的 React 编码模式对应。`createRscHttpFunctionTransport(endpoint, options?)` 生成浏览器 POST 传输。 |
| `@ainess/rsc/flight/modules` | `createRscClientModuleLoader(builds)` 返回异步的模块解析函数，可传给 SSR 或浏览器解码器。每项构建提供 `moduleId`、`buildId` 和返回客户端索引模块的 `load()`，加载器在创建时验证构建标识。 |

渲染器的 `render(request: RscRenderRequest): Promise<RscRenderStream>` 用 `target: RscTarget` 的 `moduleId`、`buildId` 和 `entryId` 定位入口。`input` 是组件输入，`context` 是传给请求作用域的数据。`identifierPrefix` 可设置 React ID 前缀，`signal` 可停止本次渲染。自定义渲染器可以用 `createRscRenderer(options: RscRendererOptions): RscRenderer` 提供构建标识和入口名单，以及返回 `AsyncIterable<Uint8Array>` 或其 Promise 的 `render()` 回调。回调收到涵盖调用和流关闭的信号。目标版本或入口不匹配时，`RscRenderError(code, message)` 的 `code` 分别是 `BUILD_MISMATCH`、`ENTRY_NOT_FOUND`。

`formatRscFunctionReference(target: RscFunctionTarget): string` 将 `moduleId`、`buildId` 和 `functionId` 用斜线连接。`parseRscFunctionReference(reference: string): RscFunctionTarget` 取回三段标识。格式非法时抛出 `TypeError`。`RscFunctionError(code, message, options?: ErrorOptions)` 可标记跨传输的 `BUILD_MISMATCH`、`FUNCTION_NOT_FOUND`、`INVALID_ARGUMENTS`。

产物目录由可信部署方提供，装载后保持不可变。`getRscBuildAssets()` 和 `startRscArtifactWorker()` 只接受其解析到的同一个 `@ainess/rsc` 模块实例生成的原始句柄。`assertVerifiedRscArtifact(artifact)` 对其它值抛出 `TypeError`。应用经多份安装装配时，可以在接收方使用 `openRscArtifact(directory)` 重新验件。自定义 Worker 可用 `loadRscRenderer(directory)` 独立验件。构建工具可用 `walkRscArtifactFiles(root, signal?)` 枚举暂存目录中的普通文件相对路径，用 `readRscArtifactFile(root, path, { signal?, sizeLimit? }?)` 读取可信路径并计算 `{ size, sha256 }`。超过可选大小限制时停止读取并抛错。

生产运行环境是 Node `^22.13.0 || >=24.11.0`。本版 Flight 使用 React、React DOM 和 `react-server-dom-webpack` `19.3.1`。SSR 产物通过应用的依赖解析与宿主使用同一份 React，浏览器也解析到宿主共用的 React 实例。`/http` 使用 `@ainess/http`，`/micro` 使用 `@ainess/micro` 和 `@ainess/rpc`。

`RscManifest` 描述格式 `version`、构建标识 `moduleId` 和 `buildId`、渲染入口 `entries` 和可选函数名单 `functions`。`runtime: RscRuntimeCompatibility` 含 Flight `format` 及 `react`、`reactDom`、`flight` 的版本。`targets: RscArtifactTargets` 给出服务端和可选的 SSR、浏览器入口文件。`files` 的 `RscArtifactFile` 项记录相对 `path`、字节数 `size`、小写十六进制 SHA-256 `sha256` 和可选 `public: true`。

清单文件路径使用可按 Unicode 逐段编码的相对路径。可选 `styles` 字段按层叠顺序列出页面样式表，例如 `["browser/base.css", "browser/theme"]`。每项须是 `files` 中已标记 `public: true` 的唯一路径。HTTP 资源处理器以 `text/css` 提供这些文件。省略 `styles` 或写 `[]` 表示页面无需加载样式。其他公开文件仍可通过资源 URL 获取。

## 应用内加载

加载器从 `rsc-manifest.json` 读取入口路径。`targets.server` 指向服务端 ESM，导出 `render(request)`，含 Server Functions 时还导出与清单匹配的 `functionIds` 和 `invoke(request)`。可选 `targets.ssr`、`targets.browser` 指向各运行环境的索引，导出 `clientModules`，键是客户端引用 ID，值是返回模块命名空间的加载函数。编写组件、客户端组件与函数模块后由构建器生成这些文件。 [源文件写法](../rsc-build/README.md#源码文件) · [模块加载用例](test/modules.test.js)

`loadRscRenderer(directory, options?: RscModuleLoadOptions): Promise<LoadedRscRenderer>` 返回渲染器及 `manifest`、可选的 `functions`。`loadRscSsrBuild()` 使用同样的目录和 `signal` 选项，返回可交给客户端模块解析器的 `RscClientBuild` 或 `undefined`。`getRscBuildAssets()` 返回 `RscBuildAssets`，其中 `ssrBuild` 为 SSR 加载配置，`browserBuild: RscBrowserBuild` 包含 `moduleId`、`buildId` 和索引的 `url`，`styles` 为有序的公开样式 URL。

加载过程中取消会停止校验或等待导入，并以 `signal.reason` 拒绝本次调用。文件读取和模块导出的独立失败照常传播。Node 会继续执行已开始求值的 ESM 模块，其他调用者可以等待同一个入口。模块顶层创建的定时器和连接由模块管理。

先用 [`@ainess/rsc-build`](https://github.com/cevio/ainess/blob/main/packages/rsc-build/README.md) 构建应用模块。Worker 可以使用如下入口。

```js
import { workerData } from 'node:worker_threads'
import { loadRscRenderer } from '@ainess/rsc/modules'
import { serveRscWorker } from '@ainess/rsc/worker'

const renderer = await loadRscRenderer(workerData.directory)
serveRscWorker(renderer)
```

应用通过公开函数启动 Worker、调用和清理。

```js
import { fileURLToPath } from 'node:url'
import { startRscWorker } from '@ainess/rsc/worker'

const renderer = await startRscWorker(new URL('./renderer.mjs', import.meta.url), {
  workerData: { directory: fileURLToPath(new URL('./artifacts/first/', import.meta.url)) },
})
try {
  const result = await renderer.render({
    target: { moduleId: 'catalog', buildId: 'first', entryId: 'listing' },
    input: { title: 'Catalog', initial: 0 },
    context: null,
  })
  try {
    for await (const bytes of result.flight) process.stdout.write(bytes)
  } finally {
    await result.close()
  }
} finally {
  await renderer.close()
}
```

Worker 的 `entry` 接受文件路径或 URL，启动默认使用 `--conditions=react-server`。`RscWorkerOptions` 的 `workerData` 与渲染输入和上下文使用结构化克隆。`signal` 可取消启动，`execArgv` 可提供其他 Worker 启动参数。`shutdownTimeoutMs` 默认 5000，接受 0 到 2147483647 的整数毫秒。就绪的 `RscWorker` 提供 `render()`、可选的 `functions` 及 `close(): Promise<void>`。关闭时停收并清理本 Worker 的调用，等待 Worker 内的 `dispose()`，达到关闭期限后终止。`serveRscWorker(renderer, options?: RscWorkerServiceOptions): void` 在 Worker 入口安装接收端，应用可提供 `functions` 和 `dispose()`。Worker 使用自己的 Cordis 作用域时，将该作用域的清理函数传入 `dispose`。

## HTTP 和远程部署

- 使用 `ctx.http.route()` 挂载适配器返回的 HTTP 中间件。由 `resolveRequest(request)` 同步或异步返回渲染请求，将 URL、应用输入和鉴权结果映射到 Flight 调用。HTTP 请求断开会结束对 `resolveRequest` 的等待，渲染请求提供的信号也可结束开流等待。取消会中断已开始的 Flight 响应。HTTP 错误事件仍报告独立的流与清理故障。资源处理器适用于路径包含构建身份且以 `/*` 结尾的路由，仅服务清单声明为公开的文件，未知资源返回 404。缓存策略默认为一年不可变，可由宿主预先设置 `Cache-Control`。
- 在提供方用 `createRscRpcMethod()` 注册渲染器，等 RPC 就绪后对应用使用的服务名登记。在调用方将必填的 `service` 传给 `createMicroRscRenderer()`。两端的 `method` 默认 `rsc.render`。可以用 `timeoutMs`、`firstResponseTimeoutMs`、`readIdleTimeoutMs` 设置总时限、首响应时限和读空闲时限。传输沿用既有的流控、连接复用和取消语义。
- Micro 请求中的 `input` 和 `context` 使用受 RPC 帧大小约束的 UTF-8 JSON。RSC 方法检查 JSON 调用结构，Flight 字节直接使用 RPC 流，大块数据会分帧。宿主负责认证和数据投影，提供方负责入口参数的业务校验。RPC 方法、登记和连接由装配它们的 Fiber 管理。
- `RscRenderStream.flight` 只接受一个消费者，重复获取迭代器会抛错。本地渲染在调用方取消后释放暂停的迭代器。准备阶段收到取消时，框架先释放随后到达的迭代器，再向调用方报告取消。调用方主动放弃读取时等待 `close()`，以确认清理完成。应用停止时先停入口并排空，再释放渲染器和连接。打开渲染或读取 Flight 时发生的构建不匹配和入口缺失错误，Micro 适配均映射为 RPC `NOT_FOUND`。

`RscRpcMethodOptions` 提供服务端的可选 `method` 名称。`MicroRscRendererOptions` 与 `MicroRscFunctionInvokerOptions` 还接受客户端的 `service` 和上述三个时限。时限省略时沿用 Micro 的流选项。 [Micro 调用方式](../micro/README.md)

`RscClientModuleLoader` 接收 Flight 模块引用 ID，返回模块导出记录或其 Promise。`RscClientBuild` 为 `createRscClientModuleLoader()` 声明已允许的模块与构建标识及其 `load()`，由该回调提供客户端索引。`RscFlightMode` 是 `'development' | 'production'`。`RscFlightRenderOptions` 提供构建标识、请求上下文、取消、React ID 前缀，以及可返回错误摘要的 `onError(error)`。`renderRscFlight()` 返回字节异步生成器，`getRscRenderContext()` 从本次 React 调用读取 `RscFlightRenderContext`，其中 `signal` 取决于调用方是否提供。函数端的 `RscFlightFunctionOptions` 提供构建与函数名单、按 ID 注册的实现和同一错误回调。实现与清单不匹配时创建调用器会抛错。

同一个 SSR 或浏览器解码器会共享正在加载和已经加载成功的客户端模块。加载失败会传回当前消费者，后续 Flight 可以重新请求同一引用。根模型失败时，SSR 解码器销毁仍在读取的 Node 流，普通异步迭代器会收到清理通知。浏览器解码器取消仍在传输的响应。根模型成功后，两种解码器都会继续读取延迟数据，浏览器读到末尾时释放读取锁。

多个独立 Flight 组合成同一份 HTML 时，宿主为每次渲染提供页面内唯一且稳定的 `identifierPrefix`，避免服务端组件的 React `useId()` 生成重复 DOM ID。直接调用时可省略，沿用 React 的默认空前缀。自定义渲染器需将该选项传给 `renderRscFlight()`。

宿主应用负责页面布局和 HTML 渲染。组装文档时先输出 SSR 正文，以 import map、内联 Flight 数据、水合入口的顺序把脚本放在 `</body>` 前。浏览器随后用该次渲染的 Flight 水合。独立 Flight 响应按传输流控持续发送。 [HTTP、SSR、水合与 Micro 装配](https://github.com/cevio/ainess/blob/main/packages/rsc-build/test/browser.integration.js)

## HTML 与脚本

`@ainess/rsc/html` 使用 HTML 分词器处理 UTF-8 字节流。先调用 `prepareRscHtmlScripts(options?: RscHtmlScriptOptions): RscHtmlScripts` 装配脚本预算，再用其 `createOrderTransform()` 为每份文档创建 Node Transform，将脚本按原顺序放在 `</body>` 之前。省略 `</body>` 时放在 `</html>` 前或流末尾。普通标签、属性、空白和脚本保留原始内容。正文按输入块转发，例如首块中的 `<p>已就绪` 可以在结束标签到来前输出。HTML 解压与压缩由 HTTP 宿主管理。

完整文档使用 `preserveScriptPositions: true` 时，转换器为每个脚本在原位置和尾部各生成一条唯一注释。该选项默认为 `false`。自行组装片段时，每份文档调用一次 `createRscHtmlScriptMarkers()`，将返回的 `placeholder(index)` 用作收集器回调，尾部按相同索引写入 `tail(index)` 和紧跟其后的原始脚本。

浏览器在调用 `hydrateRoot()` 前等待 `restoreRscHtmlScripts(element, signal?)`。它仅恢复指定元素内有标记的脚本。没有原位置标记时直接完成。有标记且浏览器仍在解析文档时等待解析结束，取消会以原信号原因结束等待，即使另一个监听器阻止了信号事件传播。首次查找为文档注释建立弱引用索引，各区块共享，新增片段时按需刷新。节点移动保留其执行状态。若加载器已删除脚本，恢复函数会清理该脚本的位置标记。缺少配对的尾部标记会抛错，补全标记后可重试。手工组装时，用独立 HTML 注释隔开已标记脚本序列和随后输出的无标记脚本，保留最后一个脚本的位置边界。

宿主组合 HTML 片段时，可用 `createCollector(placeholder)` 将脚本原位置替换为应用提供的一条 HTML 注释。索引从 0 开始。正文经 `markup` 流式输出，完整消费后 `scripts` 包含有序的原始脚本元素。每个文档或片段各自创建一个转换器，在 `pipeline()` 传递请求的取消信号。流结束、失败或被销毁时会释放内部解析与暂存数据，调用方可继续使用已收集的 `scripts`。下面的最小示例生成带位置标记的正文和稍后发送的脚本。

```js
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { prepareRscHtmlScripts } from '@ainess/rsc/html'

const htmlScripts = prepareRscHtmlScripts()
const { markup, scripts } = htmlScripts.createCollector(index => `<!--script-${index}-->`)
const html = await pipeline(Readable.from(['<p>hello</p><script src="/boot.js"></script>']), markup, text)
// html === '<p>hello</p><!--script-0-->'
// scripts[0] === '<script src="/boot.js"></script>'
```

`maxDeferredScriptBytes` 默认 4 MiB，接受正安全整数，无效预算在 `prepareRscHtmlScripts()` 装配时抛出 `TypeError`。复用返回值创建多个转换器时，各自按原 UTF-8 字节累计脚本的开始标签、内容和结束标签，超出预算的流报告 `RangeError`。尚未解析完成的单一标记最多缓存 256 KiB，整页模式的文档结束标签及尾随空白、注释最多保留 64 KiB。无效 UTF-8、未闭合的脚本、模板或外部命名空间内的嵌套脚本通过流报告。失败前已发送的正文可能只有一部分。

## Server Functions

应用用 `'use server'` 源文件声明函数，经服务端组件属性把引用传给客户端组件。调用器的 `invoke(request: RscFunctionRequest): Promise<RscRenderStream>` 接收函数 `target`、React 原生编码的参数流 `body`、媒体类型 `contentType`、宿主授权后的 `context` 和可选 `signal`。业务执行中的异常按 React Flight 错误语义交给调用方。构建过期、函数不在清单中以及参数编码错误有单独的传输错误。 [函数源码](../rsc-build/README.md#server-functions)

- HTTP 宿主选择 POST 路径，用 `authorize(request, target)` 认证用户、校验来源或 CSRF 凭据、判断该用户能否访问目标，并返回需要传到服务端的上下文。回调在读取参数前执行，拒绝时抛出 HTTP 错误。`maxRequestBytes` 默认 64 KiB，限制普通文本和 multipart 两种入参，包括文件内容。React 解码参数需要在服务端读取完整的有限大小请求。结果按收到的 Flight 字节持续输出。可选 `signal` 与客户端断开信号共同控制调用及结果流。取消时会清理已取得的结果，并结束正在读取的未完成 HTTP 上传。
- 取消会结束 HTTP 对授权、提供方开流和首个有效 Flight 字节的等待。提供方可以按调用信号停止自己的工作，HTTP 适配会关闭迟到的流。与取消并发发生的独立错误沿用宿主错误处理。处理器跳过首字节前的空块，在开始发送 Flight 前将 `RscFunctionError` 映射为状态码。参数错误为 400，构建或函数不可用为 404。独立安装的函数提供方抛出已定义的错误时也沿用这组状态码。空流正常结束时返回 200。读取失败后的清理错误通过宿主错误事件报告，响应仍按读取错误处理。
- Worker 通过 `serveRscWorker(renderer, { functions: renderer.functions })` 暴露对应产物的函数。HTTP 宿主可直接使用就绪 Worker 返回的 `functions`。远程部署使用 `createRscFunctionRpcMethod(invoker, { method }?)` 注册方法，在调用端用 `createMicroRscFunctionInvoker(client, { service, method?, timeoutMs?, firstResponseTimeoutMs?, readIdleTimeoutMs? })` 接入。默认方法 `rsc.invoke` 使用双向 RPC 流，OPEN 帧只携带调用目标、媒体类型和有界 JSON 上下文，参数和 Flight 结果分别按字节分帧。宿主负责受信服务之间的连接权限和上下文来源。
- Worker 可在 `invoke()` 阶段读取参数、校验目标。首次读取响应时，宿主发送一次开始消费的通知，随后通过可传输的二进制流按需传输。`createRscFlightFunctionInvoker()` 在这次读取时启动业务函数，提前关闭未读响应会释放本次调用。在流读取期间抛出的 `RscFunctionError` 和 `RscRenderError` 在宿主保留其类型和错误码，HTTP 可将首读的参数错误映射为 400。
- 提供方与 Worker 或 Micro 派发适配器解析到不同的 `@ainess/rsc` 安装时，已定义的渲染和函数错误也遵循各自原有的传输映射。
- Flight 读取与清理均失败时，Worker 和 Micro 等待清理结束，通过流报告读取错误。Worker 调用的 `close()` 可报告清理错误。只有清理失败时，流也会报告该错误。
- 浏览器解码时传入 `{ functions: { request: createRscHttpFunctionTransport('/actions') } }`。`endpoint` 也可根据函数引用返回 URL。传输接受自定义请求头、凭据和 `fetch`。等待 HTTP 响应时收到取消，传输以原信号原因结束等待，并取消随后到达的响应体。也可提供自己的 `request({ reference, body, signal })`，返回 Flight 的 Web `ReadableStream`。调用绑定在该解码器内，适用于同一页面上来自不同构建的组件。
- 请求取消和关闭响应后，支持取消的应用服务可用 `getRscRenderContext().signal` 尽早停止。应用已经提交的写入按自己的事务与幂等策略处理。函数公开 ID 是路由标识，访问权限由宿主与应用服务决定。当前表单接入从水合后生效。 [完整接入](https://github.com/cevio/ainess/blob/main/skills/ainess/references/rsc.md#用-http-接入-server-functions)

`RscBrowserDecoderOptions` 的 `mode` 使用上述 React 模式，`functions` 可提供 `request: RscBrowserFunctionTransport` 和可选的统一取消信号。`RscBrowserFunctionRequest` 用 `reference` 标识函数，`body` 是 React 编码得到的字符串或 `FormData`，`signal` 可取消本次请求。`RscHttpFunctionTransportOptions` 支持 `headers`、`credentials` 和默认取浏览器全局实现的 `fetch`。HTTP 适配以 POST 发送，响应状态失败、缺少响应体或媒体类型不符时拒绝调用。

## 验证

构建后运行 `node --test 'packages/rsc/test/*.test.js'`。测试包含真实 Registry/TCP、并发传输、慢客户端背压、Worker 和取消。浏览器集成测试及说明见 [`@ainess/rsc-build`](https://github.com/cevio/ainess/blob/main/packages/rsc-build/README.md#验证)。
