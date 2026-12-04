# @ainess/rsc-next

应用已经有 Next.js App Router 页面，希望嵌入独立发布的 Ainess RSC 区块时，使用 Next 适配。原生 Next 页面通过 Ainess 现有监听器提供。 [包手册](https://github.com/cevio/ainess/blob/main/packages/rsc-next/README.md) · [共享监听器](http-next.md)

## 装配监听器和页面

用 `withRscNextContentFirst(httpNext({ dir, dev: false, routing: 'koa-first' }))` 作为 `httpListener` 的 `prepare`。装饰器转发启动信号和绑定能力。Next 构建仍通过 `next build` 管理。App Router 的 `next.config.mjs` 里加入 `serverExternalPackages: ['@ainess/rsc-next']`。保留 HTML 输出顺序所需的 `maxDeferredScriptBytes` 默认每文档 4 MiB，Next 原生脚本也计入。传入的值须为正安全整数，创建适配器时会检查该配置。

启用全页排序时，在各个根布局包住整个 `html`。原生组件仍可在 JSX 里插入 JSON-LD。服务端直接输出子树，浏览器在初次水合前等待文档解析并恢复脚本位置。站内导航复用同一文档的结果。

```js
import { createElement } from 'react'
import { RscNextDocument } from '@ainess/rsc-next/client'

/** @param {{ children: import('react').ReactNode }} props */
export default function RootLayout({ children }) {
  return createElement(RscNextDocument, null, createElement('html', null, createElement('body', null, children)))
}
```

下面的 Server Component 工厂接收应用已准备好的 Worker 或 Micro 渲染器、验证过的构建和浏览器运行时入口。应用按请求生成渲染输入及服务端上下文，再把结果交给 `RscNextIsland`。在页面内用不同 `id` 创建多个区块。

用 `getRscBuildAssets(await openRscArtifact(directory), assetBase)` 得到已编码且有序的 `styles` URL。页面按该顺序生成 `<link rel="stylesheet">`。

用 `prepareRscNextRouteFragment()` 为每个区块选择表示。首屏返回 HTML 和有界 Flight 快照。页面可在独立的 `Suspense` 边界内准备各区块，让首屏与快区块先发出。Next 切页或调用 `router.refresh()` 时，区块通过同一 Next RSC 响应直接流式传输 Flight。用 `prepareRscNextFragment()` 或 `prepareRscNextNavigationFragment()` 可显式准备相应表示。

在同一个 Node.js 运行环境中，宿主的 `withRscNextContentFirst()` 和 Next 项目的 `prepareRscNextRouteFragment()` 可以来自同版的不同安装。导航状态仍按每次 HTTP 请求的异步作用域隔离。

HTML 片段入口负责关闭已打开的渲染流。渲染与关闭同时失败时保留原始渲染错误，只有关闭失败时传播关闭错误。

```js
import { createElement } from 'react'
import { connection } from 'next/server'
import { getHttpRequestSignal } from '@ainess/http/request-signal'
import { RscNextIsland } from '@ainess/rsc-next/client'
import { prepareRscNextRouteFragment } from '@ainess/rsc-next/fragment'

/**
 * @param {import('@ainess/rsc').RscRenderer} renderer
 * @param {import('@ainess/rsc').RscRenderRequest} request
 * @param {import('@ainess/rsc-next/fragment').RscNextRouteFragmentOptions} options
 * @param {string} runtimeUrl
 */
export async function renderModule(renderer, request, options, runtimeUrl) {
  await connection()
  const fragment = await prepareRscNextRouteFragment(renderer, {
    ...request, signal: request.signal ?? getHttpRequestSignal(),
  }, options)
  return createElement(RscNextIsland, { fragment, runtimeUrl })
}
```

`options.ssrBuild` 和 `options.browserBuild` 都来自 `getRscBuildAssets()`。应用保留该不可变 SSR 描述供并发请求复用模块解析，用 `createRscAssetHandler()` 提供清单允许的公开资源。用 `createRscFunctionHandler()` 装配 `options.actionPath` 指定的同源函数端点，传入应用授权，并按精确构建分派。页面用现有 HTTP 请求信号传给 `request.signal`。`maxFlightBytes` 和 `maxInlineFlightBytes` 的默认值分别为导航流和首屏快照各 1 MiB。 [构建目录和函数调用装配](rsc.md)

把以下模块编译为浏览器 ESM，通过 `runtimeUrl` 提供。浏览器按文档基址解析运行时 URL 和默认的构建索引 URL。Next 静态资源、Ainess 运行时和构建索引可以分别部署。让该模块、独立构建的 JSX 和 React 导入解析到相同的 Ainess React ESM。使用 import map 时，将作用域限定到这些产物及运行时的 URL 目录。 [真实浏览器运行时装配](https://github.com/cevio/ainess/blob/main/packages/rsc-next/test/next.integration.js)

```js
export { hydrateRscNextIsland, mountRscNextIsland } from '@ainess/rsc-next/browser'
```

应用退出时先关闭 HTTP 监听，再释放 Worker 或 Micro。浏览器离开页面时取消该次区块的函数调用、解码及挂载。直接调用浏览器水合或挂载入口时，使用返回的清理函数取消该区块的在途动作并卸载 React 根。区块可在缺少原生 `AbortSignal.any()` 的浏览器中使用取消信号。应用管理传入的信号。Next 的路由缓存仍可回放已接收的 Flight，HTTP 请求或 Next 消费的流被取消时停止上游渲染。

Chrome 115 验证了独立浏览器入口的水合、导航挂载和取消。应用在 Next 触发模块加载后才放置区块的 import map 时，浏览器须支持在同一文档中追加映射。生产集成示例适用这一部署条件。

独立组件的脚本在首份 HTML 中随正文后置。区块水合入口恢复这些节点在组件中的位置，保留脚本执行状态。需要在每次站内导航挂载时运行初始化逻辑，可在客户端组件中使用 effect。
