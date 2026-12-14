# @ainess/rsc-host

把独立发布的 React Server Components 构建装到一个现有 Ainess HTTP 服务。应用可以在启动时预挂载构建，也可以在运行中按版本接入新的构建。宿主通过应用提供的渲染器输出 SSR 文档和导航 Flight，并提供浏览器资源和可选的 Server Functions。

## 配置

应用直接向挂载函数传入 HTTP 路由接口和宿主选项。使用配置中心的应用可以先在自己的装配层解析配置，再挂载构建及路由。通过 Controller 运行已编译的网站时，也可以由 `@ainess/rsc-client` 代为挂载。 [可复制的 Controller 站点](../../skills/ainess/samples/rsc-site/README.md) · [从配置中心更新文档元数据](../rsc-client/README.md#从配置中心更新文档元数据)

## 公开入口

| 入口 | 用法 |
| --- | --- |
| `@ainess/rsc-host` | `mountRscHost(http, options): Promise<RscHost>` 接受提供 `route()` 的 HTTP 服务和包含 `pages` 的 `RscHostOptions`，校验构建并注册页面、公开资源及可选 Server Functions 路由，返回 `{ close() }`。 |
| `@ainess/rsc-host` | `mountRscHostRenderer(http, options): Promise<RscHostRenderer>` 使用相同的 HTTP 接口及通用 `RscHostRendererOptions`，注册公开资源及可选 Server Functions 路由，返回 `{ renderPage(), close() }`。应用的 HTTP Controller 注册页面 URL。 |
| `@ainess/rsc-host/browser` | `hydrateRscHostPage(options?: RscHostHydrationOptions): Promise<RscHostBrowserRoot>` 水合当前文档，返回扩展了 `navigate()` 和 `refreshSlot()` 的 React `Root`。 |

宿主环境使用 Node `^22.13.0 || >=24.11.0`。依赖 `@ainess/rsc` 的公开契约，应用提供 `@ainess/http` 和匹配构建的 React、React DOM、`react-server-dom-webpack` `19.3.1`。Worker 和 Micro 是应用可以选择的独立传输。浏览器里的 React 和 React DOM 由应用提供，同页构建共享同一实例。 [React 水合文档](https://react.dev/reference/react-dom/client/hydrateRoot)

## 挂载选项

| 选项 | 契约 |
| --- | --- |
| `builds` | 启动时预挂载的 `RscHostBuild` 列表，可以传 `[]`。每项以 `{ directory, renderer, functions?, artifact? }` 提供本地不可变产物。宿主可复用同一 `@ainess/rsc` 模块实例生成的句柄，此时 `directory` 需匹配 `artifact.root`。省略句柄或传入宿主无法识别的句柄时，宿主使用配置的 `directory` 重新验件。渲染器实现 `RscRenderer`，函数调用器实现 `RscFunctionInvoker`。 |
| `resolveBuild` | 可选。接收只读的 `{ moduleId, buildId }` 和 `{ signal: AbortSignal }`，返回 `Promise<RscHostBuild \| undefined>`。首屏、导航和公开资源请求遇到尚未加载的构建时调用。 |
| `assetsPath` | 公开资源的根相对路径，如 `/rsc-assets`。占用其下的 GET 和 HEAD，按版本提供清单中的公开文件。路径使用字母、数字、点、下划线、连字符和 `~`，每段有实际名称。 |
| `pages` | 每项为 `RscHostPage`，指定 `path`、浏览器入口 `clientEntry` 和 `resolve(request, signal)`。该回调返回 `{ slots, title?, lang?, nonce? }` 或其 Promise。每个 slot 指定 `{ target: { moduleId, buildId, entryId }, input, context }`。宿主按 slot 的位置为每次渲染分配独立的 React ID 前缀。可选 `importMap` 解析浏览器裸模块名，可选 `layout(views)` 渲染有序的 slot。 |
| `action` | 可选 `RscHostActions`，包含 `{ path, authorize, maxRequestBytes? }`。在这条 POST 路由上，宿主先调用 `authorize(request, target)`，再读取参数并分派到匹配的模块、构建和函数。回调返回服务端上下文或其 Promise，也可抛出 HTTP 错误。请求参数默认至多 64 KiB。 |
| `maxInlineFlightBytes` | 页面允许内联的原始 Flight 字节总数，默认 1 MiB，需为正安全整数。超限会停止当前页面流并取消渲染。 |
| `maxDeferredScriptBytes` | 每个页面内组件脚本的原始 HTML 总字节预算，默认 4 MiB，需为正安全整数。配置无效时，挂载以 `TypeError` 拒绝。超限会取消页面渲染。 |
| `signal` | 启动信号。取消会阻止发布路由或回滚本次注册。 |

页面的浏览器入口可用根相对路径或 HTTP URL。页面回调可读取应用自己的身份和输入，`context` 随该次服务端调用传递。省略 `title` 或 `lang` 时 HTML 省略对应的标题或语言属性。`nonce` 传给宿主生成的脚本以配合应用的 CSP。宿主从选中的构建生成资源位置，按清单的 `styles` 顺序加载样式表。省略 `styles` 或写 `[]` 表示该构建无需挂载样式。其他公开文件可通过资源 URL 获取。选中的入口未注册时返回 404，重复构建或冲突路由在挂载阶段报错。路由冲突会清理本次已注册的路由。

Server Functions 按调用引用分派到已经加载的构建，包含通过页面或资源请求加载的版本。函数在发送首个 Flight 字节前报告参数错误时返回 400，构建或函数不可用时返回 404。由同一进程内另一份 `@ainess/rsc` 安装提供的已定义函数错误沿用这组状态码。

## 运行中接入构建

`mountRscHost()` 和 `mountRscHostRenderer()` 共用 `resolveBuild`。应用选择部署位置和查找方式，按构建标识返回对应版本的本地产物与渲染器。宿主按预挂载规则校验产物，核对清单的 `moduleId` 和 `buildId`，再将该版本登记到宿主实例。页面会继续检查 slot 的 `entryId`，并使用所选构建的 SSR 客户端模块、浏览器模块和样式。 [运行时注册示例](https://github.com/cevio/ainess/blob/main/skills/ainess/references/rsc-host.md#运行中接入构建)

同一模块的多个版本可同时服务。已登记的版本在宿主生命周期内继续可用，部署方须保留其产物和渲染器。浏览器可直接请求 `<assetsPath>/<moduleId>/<buildId>/...`，也可在从未渲染过该页的宿主副本上先发 GET 或 HEAD。资源范围由清单的公开文件决定，默认缓存头为 `Cache-Control: public, max-age=31536000, immutable`。

同一版本的并发首次请求共享一次构建解析与校验，解析使用宿主挂载时的异步上下文。返回 `undefined` 时页面和资源请求返回 404，回调拒绝或产物校验失败时按 HTTP 错误契约处理。后续请求可以再次尝试加载。请求取消只结束该请求的等待，宿主关闭时会取消共享解析，回调可使用其 `signal` 停止查找或准备工作。应用负责释放自己创建的渲染器、Worker 和 Micro 连接。

## 从 HTTP Controller 渲染

`mountRscHostRenderer(http, options)` 使用 `RscHostRendererOptions`，即挂载选项中除 `pages` 外的配置。Controller 在本次请求中完成鉴权、参数校验和业务查询，然后调用 `host.renderPage(request, content, page)`。它使用与 `mountRscHost()` 相同的 HTML 和 Flight 协商、构建解析及流式输出。返回的 `Promise<void>` 在 HTTP 响应设置后完成，读取响应的过程继续由 HTTP 和宿主的流管理。

`content` 是 `RscHostPageContent`，包含 `slots` 和可选的 `title`、`lang`、`nonce`。 `page` 是 `RscHostPageOptions`，包含 `path`、`clientEntry` 以及可选的 `importMap`、`layout`。例如参数化 Controller 可使用 `path: '/articles/:id'` 作为该页面的标识，实际参数从 `request.params` 读取。宿主在设置响应前加载并选定对应的模块、构建和入口，延迟开流时使用那次选定的目标。请求断开会结束本次加载等待并取消渲染。

在 Cordis 的清理函数中等待 `host.close()`。它释放宿主注册的资源和 Server Functions 路由，并取消共享构建解析、在途渲染和函数响应。仍在等待页面解析、函数授权、开流或首个 Flight 字节的请求随之结束，迟到的流由 HTTP 适配关闭。已开始发送的 HTML、导航和函数响应会中断。与取消同时发生的独立 HTML 转换错误保留原始原因，独立的解析和流错误继续交给 HTTP。HTTP Controller 的 URL 及应用注入的渲染器由对应装配管理。 [真实 Controller 示例](test/host.test.js)

## 输出与生命周期

浏览器按页面文档基址解析宿主提供的构建资源路径。应用可以从另一个来源的 CDN 加载水合入口，构建索引仍从页面配置的资源路径加载。

宿主先输出文档头和 SSR 正文，再在 `</body>` 前依次发送 import map、按原顺序排列的组件脚本、内联 Flight 数据和水合入口。组件脚本在正文留下 HTML 注释占位。水合前，浏览器将同一个已解析的脚本节点放回其组件位置，保留浏览器的执行状态。组件脚本执行时可以读取完整正文。依赖原父元素或解析位置的行为（例如 `document.write()`）应在客户端组件内通过 ref 初始化。嵌入模板或 SVG 等无法安全移动的脚本会令该页面渲染失败。宿主先发送文档头，各 slot 独立打开、解码，并使用独立的 Suspense 边界。React 的 `onShellReady` 发送已就绪的布局，后续区块的 HTML 在就绪时继续到达。浏览器先显示初始布局；React 发送的隐藏分段在页尾的 reveal 脚本执行后替换各自的占位。Flight 捕获受页面级字节预算约束，同一份 Flight 用于 SSR 和水合。Server Functions 的响应沿原有 Flight 流发送。 [React SSR 文档](https://react.dev/reference/react-dom/server/renderToPipeableStream)

SSR 页面默认采用 `Cache-Control: no-store`，可由现有 HTTP 中间件预设。宿主为它生成的脚本添加 `nonce`。浏览器入口使用与服务端相同的 `layout(views)`，默认按 slot 顺序插入有 key 的 Suspense 边界。宿主和远程渲染器使用相同的开发或生产 Flight 模式。浏览器入口的 `signal` 可取消等待水合、页面更新和 Server Functions 调用。布局准备中收到取消时，水合以取消原因拒绝，React 根尚未创建。应用按自己的生命周期调用 `root.unmount()`。

水合、页面导航和局部刷新可在缺少原生 `AbortSignal.any()` 的浏览器中组合取消信号，保留触发取消的原始原因。水合失败会取消该次装配启动的操作。操作结束或根卸载时清理相应的取消监听。Chrome 115 的验证覆盖水合、沿用初始映射的页面导航和局部刷新，以及在途导航取消。

按目录校验时，宿主扫描构建文件并校验其摘要。传入已验证句柄时，宿主复用原清单并检查运行时兼容性。宿主按实际请求加载构建的 SSR 客户端模块。部署新产物时分配新构建 ID，并继续提供仍有客户端引用的旧构建。

### 跨构建共享浏览器模块

水合入口先按文档基址检查初始 import map，通过后才解码 Flight、加载客户端构建、恢复脚本位置并挂载 React 根。校验失败时可以修正映射，再调用 `hydrateRscHostPage()`。客户端导航会在加载目标页面的构建前追加所需的映射。目标页面的 URL、相对模块键和 scope 按目标页面地址解析，裸模块名保持原名。相同 scope 内重复声明同一绑定会复用已有映射，改绑已有键会拒绝导航。新脚本沿用首份文档的 CSP nonce。应用应给独立构建使用各自的资源 scope，并把共享 React 指向同一份实例。浏览器已经解析的模块会沿用原结果，部署时须先登记新映射再首次加载对应模块。 [HTML 标准中的 import map 合并](https://html.spec.whatwg.org/multipage/webappapis.html#merge-existing-and-new-import-maps)

独立构建按 `moduleId/buildId` 隔离各自的私有脚本，索引路径取自清单。对兼容的布局模块，两个构建可使用同一份 [`browserSharedModules` 精确名单](../rsc-build/README.md#生产模式如何选择文件)。例如两边都外置 `react`、`react/jsx-runtime` 和 `dashboard-shell`，页面都提供以下映射，资源服务提供相应的浏览器 ESM。

```js
const importMap = { imports: {
  react: '/runtime/react.js',
  'react/jsx-runtime': '/runtime/jsx.js',
  'dashboard-shell': '/shared/dashboard-shell-v1.js',
} }
```

浏览器在同一文档内只加载并执行一次相同 URL 的模块。布局升级不兼容时使用独立 URL 和对应的 scope。未声明共享的布局仍随各自的构建加载。宿主可继续通过 `resolveBuild` 接入新模块和版本，无需把页面组件编入宿主。

## 浏览器入口文件

应用通过 `pages[].clientEntry` 或手工渲染的 `page.clientEntry` 指定浏览器入口 URL。宿主按构建清单与应用提供的 URL 加载构建索引，页面注册由应用的 resolver 或 HTTP Controller 提供。将下列 ESM 入口打包并部署到该 URL。

`RscHostHydrationOptions` 的 `layout` 和 `resolveLayout` 均可省略，默认按区块顺序渲染。`RscHostLayout` 接收有序的 React 节点数组并返回 React 节点。使用了自定义服务端布局时，浏览器入口提供同样的布局。`resolveLayout(page)` 的 `RscHostNavigationPage` 提供路由 `path`、当前目标 `url: URL` 和浏览器 `clientEntry`，可返回布局或 `undefined`。`signal` 控制浏览器端等待和请求，`onRecoverableError` 传给 React 的 `hydrateRoot()`。

```js
import { hydrateRscHostPage } from '@ainess/rsc-host/browser'

const root = await hydrateRscHostPage()
// 应用可以用 root.navigate() 和 root.refreshSlot() 更新页面。
// 销毁本次浏览器装配时调用 root.unmount()。
```

## 切换页面与刷新区块

| 浏览器调用 | 请求与页面行为 |
| --- | --- |
| `await root.navigate(url, { signal? }?)` | 一次同源 GET 请求目标页面。响应标明每段 Flight 属于哪个 slot，各区块独立解码。首个区块的根视图和样式就绪后即可交给 React，并更新页面标题。页面语言与样式随视图提交。 |
| `await root.refreshSlot(index, url?, { signal? }?)` | 一次同源 GET，只渲染并更新指定位置的区块。索引从 0 开始，URL 默认取当前 RSC 页。显式 URL 可携带筛选参数，必须匹配同一页面配置和相同的区块数量。其他区块保留其视图与输入状态。 |

应用路由器决定哪些链接调用这些方法，负责 `pushState`、后退与前进。两种调用都在当前文档上运行。首次加载的浏览器入口管理这份文档。不同页面有不同布局时，传入 `resolveLayout({ path, url, clientEntry })`，按服务端登记的路由和浏览器入口选择对应布局。省略时各页共用 `layout`。首次进入某页和站内切换到它应选出相同的布局。

宿主在同一个页面 GET 路由上区分 HTML 和导航响应。导航的 `Accept` 与响应类型都是 `application/vnd.ainess.rsc-navigation.v1`。局部刷新额外携带 `X-Ainess-Rsc-Slot`。服务端每次调用应用的 `resolve(request, signal)` 获取当前身份下允许的区块、输入和上下文，只启动本次请求选中的渲染。导航响应使用 `Cache-Control: no-store`，用二进制帧交错发送各区块的原始 Flight，每个数据帧最多 64 KiB。首帧元数据最多 1 MiB。首访的内联 Flight 预算只用于 HTML。

从 A 页切换到 B 页时，宿主以首次把 B 的视图交给 React 的时机决定 `refreshSlot()` 的目标。

- 交付前，刷新 A 的区块会取消这次导航，页面继续显示 A。
- B 的第一个区块就绪并交给 React 后，可以立即刷新 B 的任一区块。其他区块继续接收整页数据。成功刷新的区块保留局部结果，即使该区块的整页数据随后才到达。
- 局部刷新失败时，只恢复这个区块先前刷新成功的结果。如果这个区块还没有成功刷新过，就显示整页导航为它提供的最新视图。不同区块可以同时刷新，同一区块的后一次刷新取代前一次。
- 如果 B 的导航在完成前失败、取消或被下一次导航取代，宿主撤回 B 已展示的内容，并取消 B 上仍在进行的局部刷新。
- 布局选择或组合期间取消更新时，页面保留当前有效的内容、标题和样式。更新 Promise 以原始取消原因拒绝。

导航和局部刷新各有自己的 Promise。各自的响应接收完整、必需样式就绪、对应的根视图已交给 React 即可完成。此时 React 可能尚未提交 DOM。调用方无需等待浏览器绘制或区块内部的 Suspense 全部结束。传输失败、必需样式加载失败或取消都会拒绝对应的 Promise。已卸载的组件重新挂载时遵循 React 的状态规则。

服务端每个区块最多同时读取一块上游数据，就绪的区块轮流发送。浏览器持续读取各路 Flight。如果客户端暂停读取，有限的缓冲区填满后，同一 HTTP 响应会跟随接收端的速度减速。连接断开或操作取消会释放本次渲染。

目标页面可补充新的 import map 条目或作用域，需要浏览器支持在同一文档追加 import map。共享依赖在当前文档里的同一映射须保持兼容。浏览器会保留已注册的映射，新映射须在首次加载相应模块前生效。需要每次区块挂载都执行的初始化逻辑放在客户端组件的 effect 中。 [浏览器入口与路由调用示例](https://github.com/cevio/ainess/blob/main/skills/ainess/references/rsc-host.md#接入浏览器路由)

### 样式何时生效

收到导航元数据后，宿主按 `slotStyles` 并行下载缺少的样式，同时继续解码 Flight。每个区块的根视图和所需样式就绪后即可交付，其他区块的 Flight 可以继续传输。等待期间，新样式不参与层叠。切换布局或新增区块时，如果根视图在 React 中挂起，宿主保留上次提交的内容和样式。区块内部的 Suspense 仍由应用控制。

React 提交对应视图时，宿主在浏览器绘制前启用目标样式，停用已无可见区块使用的样式。整页切换时，`<html lang>` 也在此时更新，避免 `:lang()` 提前改变旧页面。目标不需要 CSS 时，旧样式也保留到这次提交。

宿主按区块顺序和各构建清单的 `styles` 顺序排列样式表，同一 URL 同时只有一份样式表生效。局部刷新会保留其他区块仍需的样式，最终层叠顺序与直接打开目标页一致。应用自行挂载的节点由应用管理。

宿主通过已加载样式表的 `sheet.media` 控制生效时机，避免改写 `<link media>` 在部分浏览器触发重新下载。排查样式时可查看计算样式和 `link.sheet.media.mediaText`。节点上的 `media` 属性可能仍是加载时的 `not all`。

调整顺序时，能保留样式表的浏览器通过 `moveBefore()` 直接移动原节点。Chromium 133–153 虽然提供了该方法，移动时仍可能丢失规则或重新请求 CSS。[Chromium 的修复记录](https://chromium.googlesource.com/chromium/src/third_party/+/f80cd8879397f412fe18f4509dc1f3bc83259725)

缺少该方法或浏览器标识显示为 Chromium 154 之前的版本时，宿主在目标位置准备暂不生效的备用节点。备用样式加载完成后，宿主随 React 提交切换生效的节点。原顺序可复用时无需备用节点。若 CSS 响应使用 `no-store`，加载备用节点会再次请求该文件，等待期间旧样式继续生效。

必需的 CSS 加载失败时，整页导航恢复上一个页面，局部刷新只恢复对应区块。后续调用可重新加载该 URL。尚可回滚时，宿主会保留已停用的旧样式表，回滚时与视图一起恢复。取消或取代操作会释放不再需要的样式，`root.unmount()` 结束在途等待并移除宿主样式节点。

## 使用示例

先用 [`@ainess/rsc-build`](https://github.com/cevio/ainess/blob/main/packages/rsc-build/README.md) 构建应用模块，再将 `mountRscHost()` 放进依赖 `http` 的 Cordis 插件。浏览器入口和共享 React 模块由应用的静态资源服务提供。 [安装、启动和清理示例](https://github.com/cevio/ainess/blob/main/skills/ainess/references/rsc-host.md) · [完整浏览器装配](https://github.com/cevio/ainess/blob/main/packages/rsc-host/test/browser.integration.js)

## 验证

- 构建工作区后运行 `node --test 'packages/rsc-host/test/*.test.js'`。
- 运行 `pnpm --filter @ainess/rsc-host test:integration` 测试真实 Chromium。可通过 `AINESS_TEST_CHROMIUM_EXECUTABLE` 指定浏览器路径，使用 `NODE_ENV=production` 验证生产 Flight 模式。

在工作区根目录运行双构建导航测试，比较总览 A 和列表 B 的冷加载、首次 A → B、返回和再次进入。测试先水合 A，再点击链接调用 `root.navigate()`，以目标页受控交互完成为计时终点，等脚本请求结束后取样。测试关闭路由预取，设置 150 ms 网络延迟，记录五轮新上下文的耗时中位数。

```sh
NODE_ENV=production AINESS_RSC_BUILD_BENCHMARK=1 node --test --test-name-pattern='production navigation' packages/rsc-host/test/browser.integration.js
```

按 Chromium 网络事件统计所有外部脚本，包括预加载、无扩展名脚本和旧版 `.mjs`。每次实际下载都计入请求数，另列唯一 URL 数、缓存命中和 Flight 次数。字节取未压缩响应正文，分开记录页面产物与宿主脚本。最长链按该次取样内脚本发起关系计算。固定夹具校验默认生产构建首次切页最多三个脚本，返回和再次进入均为零。显式共享布局另行验证。
