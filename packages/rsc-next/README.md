# @ainess/rsc-next

在 Next.js App Router 页面嵌入独立发布的 Ainess RSC 构建。应用通过现有 HTTP 监听器启用全页 HTML 顺序适配，也可在同一页组合多个独立水合的区块。Next 管理自己的路由和原生 Server Actions，Ainess 函数沿现有 Flight 请求返回结果。

## 配置

应用直接提供 Next 的 HTTP 准备器、独立构建和浏览器运行时 URL。需要从配置中心读取 HTTP 或 Controller 参数时，可在对应的 HTTP 插件或应用装配层接入。Next 适配器由应用代码组合并传给监听器。 [HTTP 两种装配方式](../http/README.md#应用装配) · [Next 监听器生命周期](../http-next/README.md#开发与生产)

## 公开入口

| 入口 | 用法 |
| --- | --- |
| `@ainess/rsc-next` | `withRscNextContentFirst(prepare: HttpPrepare, options?: RscNextContentFirstOptions): HttpPrepare` 返回可交给 Ainess `httpListener` 的准备器，提供 HTML 排序和 Next 请求作用域。也导出 `RscNextFragment`、`RscNextNavigationFragment` 和 `RscNextBrowserBuild`。 |
| `@ainess/rsc-next/fragment` | `prepareRscNextRouteFragment(renderer, request, options)` 按 Next 请求返回 `RscNextNavigationFragment` 或 `Promise<RscNextFragment>`。用 `await` 取得传给 `RscNextIsland` 的片段。`prepareRscNextFragment(renderer, request, options)` 返回 `Promise<RscNextFragment>`，生成 HTML 和 Flight 快照。`prepareRscNextNavigationFragment(renderer, request, options)` 同步返回 `RscNextNavigationFragment`，在 Next 消费字节流时打开渲染。 |
| `@ainess/rsc-next/client` | `<RscNextDocument>{children}</RscNextDocument>` 接收并渲染 React 子树，在根布局协调全页脚本与 Next 水合。`RscNextIsland(props: RscNextIslandProps)` 接收 `fragment`、指向应用浏览器 ESM 的 `runtimeUrl` 和可选的 `className`，返回独立区块组件或 `null`。 |
| `@ainess/rsc-next/browser` | `hydrateRscNextIsland(element, fragment, signal, options?)` 水合已有首屏 HTML，`fragment` 接受 `RscNextFragment` 中除 `html` 外的字段。`mountRscNextIsland(element, fragment, signal, options?)` 接收 `RscNextNavigationFragment`，在导航 Flight 根模型就绪时挂载。两者接收目标 `HTMLElement` 和必填信号，返回 `Promise<() => void>`，清理函数可重复调用。`RscNextHydrationOptions` 提供 `onRecoverableError` 及 `loadBuild(build)`。默认按构建 URL 导入索引，自定义回调时返回该构建的索引或其 Promise。 |

本版适配 Next.js `16.4.6`，独立 Ainess 构建使用 React、React DOM 和 `react-server-dom-webpack` `19.3.1`。运行服务端适配需要 Node `^22.13.0 || >=24.11.0`。Next Server Component 中调用区块准备函数时，将 `@ainess/rsc-next` 加入 `serverExternalPackages`，使该入口在普通 Node React 环境运行。 [Next.js 配置文档](https://nextjs.org/docs/app/api-reference/config/next-config-js/serverExternalPackages)

直接使用浏览器入口时，传入 `signal` 取消等待和请求，退出区块时调用返回的清理函数。区块通过 Runtime 组合本地生命周期和调用方信号，适用于缺少原生 `AbortSignal.any()` 的浏览器。清理会取消该区块仍在执行的 Server Functions、释放取消监听并卸载 React 根。应用管理传入的信号以及共用它的其他区块。`RscNextIsland` 组件会随 React 生命周期完成区块清理。

Chrome 115 实测覆盖独立浏览器入口的区块水合、导航挂载和取消。若应用在 Next 已触发模块加载后才为独立构建注册 import map，浏览器须支持在同一文档中追加映射。生产集成示例采用这种部署顺序，要求支持后置 import map 的浏览器。

## 全页 HTML 顺序

用 `getRscBuildAssets(await openRscArtifact(directory), assetBase)` 取得构建入口和已经编码的 `styles` URL。页面按顺序输出样式链接。空样式数组无需输出链接。

```js
import { httpNext } from '@ainess/http-next'
import { withRscNextContentFirst } from '@ainess/rsc-next'

export function prepareNext(dir) {
  return withRscNextContentFirst(httpNext({ dir, dev: false, routing: 'koa-first' }))
}
```

把返回的函数传给 `httpListener` 的 `prepare`。装饰器转发启动信号和绑定能力，Next 可继续使用实际监听地址和端口。适配器在现有监听器上流式输出普通 HTML，将文档内所有可移动的 `<script>` 保持原始内容和顺序，在 `</body>` 前输出。Next 的外部引导脚本、内联 Flight 和 Suspense 脚本也遵循这个顺序。HTML 使用 UTF-8，支持 identity、gzip、Brotli 和 deflate。压缩 HTML 会流式解压和重压缩，依赖原响应字节的校验头会移除。Flight、Server Actions 的 Flight 响应和静态资源沿原路径传输。

启用全页排序时，在 App Router 的每个根布局用 `RscNextDocument` 包住 `<html>`。原生页面可以照常在组件内输出 JSON-LD 等脚本。爬虫在初次 HTML 响应中即可读取脚本。浏览器在 Next 水合对应内容前将已经解析的脚本节点归位，后续站内导航由 Next 随页面更新、卸载这些节点。

```tsx
import type { ReactNode } from 'react'
import { RscNextDocument } from '@ainess/rsc-next/client'

export default function RootLayout({ children }: { children: ReactNode }) {
  return <RscNextDocument><html lang="zh-CN"><body>{children}</body></html></RscNextDocument>
}
```

服务端直接渲染传入的子树，沿用 Next 和 React 的 Suspense 流式输出。浏览器对每份文档共享一次恢复工作，有位置标记时等待 HTML 解析到文档尾部，再继续初次水合。已解析的 HTML 可先显示，交互从水合后生效。同文档的刷新和站内导航共用已完成的恢复结果。

多个独立区块分别放在各自的 `Suspense` 下，由边界内的异步 Server Component 等待该区块。页面标题和已就绪区块可以在慢区块完成前通过同一份 SSR 响应到达。每次 `prepareRscNextFragment()` 会等待该区块完整的 HTML 和有字节上限的 Flight 快照；页面能否提前输出取决于等待发生的位置。Next 通过 App Router 的 RSC 响应处理站内导航与 `router.refresh()`。[流式页面示例](https://github.com/cevio/ainess/blob/main/packages/rsc-next/test/fixtures/web/app/page.jsx)

`prepareRscNextFragment()` 会关闭已打开的渲染流。渲染与清理都失败时抛出原始渲染错误。仅清理失败时抛出清理错误。两条规则均适用于 `close()` 同步抛错和返回拒绝的 Promise。

同一 HTML 的 HEAD 响应也会移除原始长度和校验头。写入方可用 `response.write()` 的返回值和 `drain` 等待后续写入。调用 `response.end()` 后，`writableEnded` 立即反映输入结束。Node 的 `finished` 在转换后的输出调用原生 `end()` 时更新，正常完成的回调和 `finish` 事件由原生响应触发。转换过程中发生错误或客户端断开时，等待中的结束回调收到错误。输入结束会释放写入方累积的 `cork()`。此后重复写入交给原生响应报告错误。适配器保留被装饰监听器的升级处理和关闭钩子。Next 在 HTTP 层完成解压和重压，文档排序复用共享 HTML 转换器。 [HTML 流处理](https://github.com/cevio/ainess/blob/main/packages/rsc/README.md#html-与脚本)

独立区块可从组件输出 JSON 数据脚本和普通脚本。首次加载页面时，区块脚本随整页脚本在正文之后到达。浏览器按位置标记将同一个脚本节点放回所属区块，再开始水合，保留该节点的执行状态。HTML 快照插入时遵循 `innerHTML` 语义。新的导航 Flight 由浏览器 React 根渲染，新的流会创建新的区块根，同一已挂载片段可复用。需要在每次挂载时执行的逻辑可放到客户端组件的 effect 中。

脚本预算 `maxDeferredScriptBytes` 默认每份 HTML 4 MiB，需为正安全整数。配置无效时，`withRscNextContentFirst()` 会在装配 HTTP 适配器前抛出 `TypeError`。超限或输入无法保持结构时结束该响应，已经收到的 HTML 可能只包含前半段。应用通过浏览器运行时加载脚本。依赖固定 DOM 位置的脚本应使用 Next 的脚本加载入口或从应用的浏览器模块加载。Next 的水合及 Suspense 内容替换会在脚本到达后发生，普通 HTML 可以先到达浏览器。 [Next.js 流式渲染文档](https://nextjs.org/docs/app/guides/streaming)

正文按输入块转发，例如 `<p>` 中的文字可以在 `</p>` 到来前发送。解析器跨输入块识别标记，单个尚未完成的标记最多缓存 256 KiB（例如特别长的属性或注释）。结束标签及其后的空白和注释最多缓存 64 KiB。脚本文本分块解析并在页尾输出。模板或 SVG、MathML 中的嵌套脚本依赖原上下文，会使该文档的转换失败。

## 嵌入构建

`runtimeUrl` 和默认加载的 `browserBuild.url` 均按区块所在文档的基址解析。Next 的 `assetPrefix`、Ainess 浏览器运行时及构建资源可以使用不同来源。跨来源 ESM 由相应资源服务提供 CORS 响应头。

三个片段准备入口都接收 `RscRenderer`、渲染请求和区块选项。请求提供精确的 `target`、业务 `input`、授权后的 `context` 与可选的 `signal`。选项必填 `id`，它作为浏览器区块标识及本次渲染的 React ID 前缀。可选 `actionPath` 是同源函数接收端，`browserBuild` 提供模块、构建和浏览器入口 URL。`RscNextFragmentOptions` 另接受 `ssrBuild` 和 `maxInlineFlightBytes`，`RscNextNavigationFragmentOptions` 另接受 `maxFlightBytes`，`RscNextRouteFragmentOptions` 同时支持这两组字段。HTML 结果含 `id`、`html`、Base64 编码的 `flight` 和 React `mode`，导航结果以字节流代替快照。

- 应用按验证过的产物登记 `RscRenderer`，用现有 Worker 或 Micro 连接，并将 `{ target: { moduleId, buildId, entryId }, input, context, signal? }` 传给 `prepareRscNextRouteFragment()`。使用 Next 的 `await connection()` 让区块在请求期间执行，用 `getHttpRequestSignal()` 提供 `request.signal`，并将准备结果作为 `fragment` 传给 `RscNextIsland`。每个区块选一个页面内唯一的 `id`，服务端 Flight、SSR 与浏览器运行时都用它作为 React ID 前缀。
- 对含客户端组件的构建，把 `getRscBuildAssets()` 返回的 `ssrBuild` 和 `browserBuild` 传给区块。用现有公开资源处理器提供该 URL 和对应资源。另以 `actionPath` 指定同源的 Ainess 函数端点，应用沿用现有宿主授权规则。
- 在装配时加载并保留不可变的 `ssrBuild` 对象。复用同一对象时，同一 React 模式下的区块请求共享 SSR 解码器和模块解析缓存。失败的模块解析允许重试，各次请求单独消费自己的 Flight 流。
- `maxInlineFlightBytes` 默认每区块 1 MiB 原始 Flight。捕获的 Flight 编成 Base64 并随 Next 的区块属性传递。构建不匹配、超限或渲染失败会拒绝该区块的准备。请求取消时关闭这次渲染流。已启用整页顺序处理时，内联 Flight 及 Next 自身的脚本还会计入文档脚本预算。
- 使用 `withRscNextContentFirst()` 装配时，路由准备函数识别 Next 的 GET RSC 请求。此时返回 `{ kind: 'navigation', id, flight, mode, browserBuild?, actionPath? }`，其中 `flight` 是由 Next 的响应消费的原生字节流。区块无需在服务端生成 HTML。普通页面请求、原生 Server Actions 和监听器作用域外的调用走 HTML 准备逻辑。自行装配请求类型时可显式调用 `prepareRscNextNavigationFragment()`。 [Next 请求表示和缓存键](https://nextjs.org/docs/app/guides/cdn-caching)
- 在同一个 Node.js 运行环境中，HTTP 适配器和 Next 项目可以解析到同版本 `@ainess/rsc-next` 的不同安装。每次调用仍从所属 HTTP 请求的异步作用域读取导航状态，并行请求各自选择区块表示。
- 导航片段在第一次读取时打开渲染。每区块的 `maxFlightBytes` 默认 1 MiB，构建不匹配或配置无效时立即报错，渲染失败或超限通过流传播，HTTP 请求或 Next 消费的流取消时关闭上游。Next 的路由缓存可以重用已接收的区块，浏览器按原顺序回放该段有界 Flight。区块卸载时取消本次解码和函数调用，路由仍持有的流可以回放。
- 应用提供 `runtimeUrl`，用到两种区块表示时，浏览器 ESM 同时导出 `hydrateRscNextIsland` 和 `mountRscNextIsland`。所有 Ainess 区块和其客户端构建共享同一份 React。可用作用域 import map 将构建里的裸模块指向应用提供的 React ESM。离开路由会取消在途函数调用并卸载区块。连接和 Worker 由创建它们的 Fiber 管理。

[服务端组件与浏览器入口示例](https://github.com/cevio/ainess/blob/main/skills/ainess/references/rsc-next.md) · [真实 Next 生产装配](https://github.com/cevio/ainess/blob/main/packages/rsc-next/test/next.integration.js)

## App Router 和浏览器文件

Next 按 App Router 约定加载 `app/layout.jsx` 和 `app/page.jsx`。根布局默认导出接收 `children` 的组件，如上面的 `RscNextDocument` 示例。页面默认导出调用区块准备函数的 Server Component，可在各自的 Suspense 边界内渲染 `RscNextIsland`。将浏览器入口部署到传给 `runtimeUrl` 的 URL，按用到的片段类型导出对应函数。下面的 ESM 入口支持首屏和导航两种表示。

```js
export { hydrateRscNextIsland, mountRscNextIsland } from '@ainess/rsc-next/browser'
```

浏览器入口和独立 RSC 源文件的名字由应用选择。 [生产夹具的根布局](test/fixtures/web/app/layout.jsx) · [区块页面](test/fixtures/web/app/page.jsx) · [独立构建源码文件](../rsc-build/README.md#源码文件)

## 验证

工作区构建后运行 `node --test 'packages/rsc-next/test/*.test.js'`。`pnpm --filter @ainess/rsc-next test:integration` 会编译 Next 生产夹具，用 Chromium 验证全页顺序、两个独立构建、原生 Server Action 和站内导航。设置 `AINESS_TEST_NEXT_TURBOPACK=1` 可用 Turbopack 运行同一套验收。测试使用本机 Chrome 或 Playwright Chromium，也可用 `AINESS_TEST_CHROMIUM_EXECUTABLE` 指定路径。
