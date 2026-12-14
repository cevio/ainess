# @ainess/rsc-host

需要在同一个 Ainess HTTP 应用里挂载独立构建、页面和 Server Functions 时，使用 `mountRscHost()`。它和 HTTP 监听器共用现有服务，通过应用提供的渲染器选择 Worker 或 Micro。 [包手册](https://github.com/cevio/ainess/blob/main/packages/rsc-host/README.md) · [构建模块](rsc-build.md)

已由 HTTP Controller 注册页面 URL 时，使用 `mountRscHostRenderer()` 准备构建及资源，再从 Controller 调用 `await host.renderPage(request, content, { path, clientEntry, importMap, layout })`。应用卸载时等待 `host.close()`，它撤销宿主路由并中断在途的 HTML、导航和函数响应。`mountRscHost()` 的页面解析等待，以及函数授权、开流和首字节等待也会结束。独立的解析、HTML 转换和流错误交给 HTTP。使用 Controller TSX 时，网站插件会完成这组装配。 [Controller TSX 网站](rsc-client.md)

预挂载和动态加载共用 `RscHostBuild`。同一 `@ainess/rsc` 模块实例生成的句柄可作为 `artifact`，对应 `directory` 传 `artifact.root`。省略句柄或宿主解析到另一份安装时，宿主按配置的 `directory` 重新验件。

函数提供方使用另一份安装时，HTTP 仍把首个 Flight 字节前出现的已定义函数错误映射为 400 或 404。 [Server Functions](rsc.md#用-http-接入-server-functions)

组件脚本预算 `maxDeferredScriptBytes` 默认每页 4 MiB。传入的值须为正安全整数，挂载时会检查该配置。

## 装配应用插件

先构建独立 RSC 产物。Worker 入口沿用 [运行时示例](rsc.md#用-http-和-worker-提供-flight)。宿主插件接收已经准备好的构建注册项、公开来源、编译后的浏览器入口和 import map。应用提供身份与授权规则。下面的示例仅允许来自指定来源的调用，并明确选择展示的构建和入口。

```js
import { mountRscHost } from '@ainess/rsc-host'

/**
 * @param {{
 *   builds: readonly import('@ainess/rsc-host').RscHostBuild[],
 *   slots: import('@ainess/rsc-host').RscHostPageContent['slots'],
 *   origin: string,
 *   clientEntry: string,
 *   importMap?: import('@ainess/rsc-host').RscHostPage['importMap'],
 * }} settings
 */
export function pages({ builds, slots, origin, clientEntry, importMap }) {
  return {
    inject: ['http'],
    /** @param {import('@deepseek-ai/cordis').Context} ctx */
    async apply(ctx) {
      await ctx.effect(async () => {
        const host = await mountRscHost(ctx.http, {
          builds,
          assetsPath: '/rsc-assets',
          pages: [{ path: '/', clientEntry, importMap, resolve: () => ({ title: 'Catalog', slots }) }],
          action: {
            path: '/rsc-actions',
            authorize(request) {
              if (request.get('origin') !== origin) request.throw(403)
              return null
            },
          },
        })
        return () => host.close()
      })
    },
  }
}
```

在应用入口按顺序启动 `http`、渲染器和页面插件，然后启动 `httpListener`。传给 `builds` 的每项包含 `{ directory, renderer, functions? }`。Worker 可提供 `renderer` 和 `worker.functions`。Micro 用 `createMicroRscRenderer()` 和 `createMicroRscFunctionInvoker()` 创建对应接口。`slots` 中的每项提供 `{ target: { moduleId, buildId, entryId }, input, context }`，宿主在设置响应前选定目标。应用卸载时关闭监听和宿主路由，再释放自己创建的 Worker 和 Micro 连接。 [框架生命周期](framework.md) · [运行时接入](rsc.md)

## 运行中接入构建

两种挂载函数都接受可选的 `resolveBuild(target, { signal })`。下面的应用先预挂载一个构建，后续由发布流程调用 `publish(release)`，传入新的构建 ID、已就绪的本地产物和渲染器。页面 resolver 选择当前版本，早期版本已发出的资源 URL 仍可以命中相应构建。用部署目录或应用服务查找产物时，可用解析器的 `signal` 取消 I/O。

```js
import { mountRscHost } from '@ainess/rsc-host'

/** @typedef {import('@ainess/rsc-host').RscHostBuild} Build */
/** @typedef {import('@ainess/rsc-host').RscHostPageContent['slots'][number]['target']} Target */
/** @typedef {{ target: Target, build: Build }} Release */

/**
 * @param {Pick<import('@ainess/http').HttpService, 'route'>} http
 * @param {Release} initial
 * @param {string} clientEntry
 */
export async function mountCatalog(http, initial, clientEntry) {
  /** @type {Map<string, Build>} */
  const published = new Map()
  let target = initial.target
  const host = await mountRscHost(http, {
    builds: [initial.build],
    assetsPath: '/rsc-assets',
    async resolveBuild({ moduleId, buildId }) {
      return published.get(`${moduleId}/${buildId}`)
    },
    pages: [{
      path: '/catalog',
      clientEntry,
      resolve: () => ({ slots: [{ target, input: null, context: null }] }),
    }],
  })
  return {
    /** @param {Release} release */
    publish(release) {
      const { moduleId, buildId } = release.target
      published.set(`${moduleId}/${buildId}`, release.build)
      target = release.target
    },
    close: host.close,
  }
}
```

页面或 GET、HEAD 资源请求首次遇到一个构建时，宿主按 `moduleId` 和 `buildId` 加载并核对清单。回调返回 `undefined` 时请求返回 404，回调拒绝或产物校验失败时沿用 HTTP 错误处理。后续请求可以再次解析该版本。并发请求共享一次加载，解析在宿主挂载时的异步上下文中运行。单个请求取消只结束自己的等待。卸载宿主会取消未完成的解析，应用随后释放自己创建的渲染器和连接。

## 跨构建共享浏览器模块

独立发布的构建默认保留各自的私有实现。同一份兼容布局若需在页面切换时复用，在各边的 [构建选项](rsc-build.md#构建一个命名入口) 设置 `browserSharedModules: ['react', 'react/jsx-runtime', 'dashboard-shell']`。精确名单还要列出实际使用的其他共享模块和子路径。各页面的 `importMap.imports` 将相同标识指向同一份浏览器 ESM，例如 `'dashboard-shell': '/shared/dashboard-shell-v1.js'`。同一文档下该 URL 只加载并执行一次。版本不兼容时使用不同 URL 和各自的资源 scope。新页面可继续由 `resolveBuild` 按需接入。

在已构建的 Ainess 源码工作区进行导航性能对照时，在仓库根目录执行 `NODE_ENV=production AINESS_RSC_BUILD_BENCHMARK=1 node --test --test-name-pattern='production navigation' packages/rsc-host/test/browser.integration.js`，验证独立构建的冷启动、首次切页、返回、重复进入、显式共享和版本升级。分别看实际脚本请求数、唯一 URL、缓存命中、页面与宿主字节、请求链、Flight 次数和五轮 150 ms 延迟下的首次交互中位数。

## 接入浏览器路由

将下面的应用入口构建成浏览器 ESM，并通过 `clientEntry` 配置其 URL。让入口和独立构建共享同一份 React。若浏览器入口部署在独立 CDN，构建索引的根相对 URL 仍以页面所在的站点为准。宿主在解码 Flight 和请求客户端模块前检查初始 import map，修正无效绑定后可在同一页面重新水合。应用路由器可以在链接点击时调用 `openPage`，在浏览器前进、后退时用 `root.navigate(location.href)` 恢复相应页面。组件可以调用 `root.refreshSlot(0)` 更新第一个区块。

```js
import { hydrateRscHostPage } from '@ainess/rsc-host/browser'

export const root = await hydrateRscHostPage()

/** @param {URL} url */
export async function openPage(url) {
  await root.navigate(url)
  history.pushState(null, '', url)
}
```

首访时各区块独立渲染，宿主先发 SSR 布局与陆续就绪的 HTML。页尾依次附上 import map、组件及 React reveal 脚本、内联 Flight 与水合入口。组件脚本按原顺序排列，`maxDeferredScriptBytes` 默认 4 MiB。首访默认允许总共 1 MiB 的原始内联 Flight，可用 `maxInlineFlightBytes` 调整。

之后切换页面只发一次同源导航请求，在一个响应里流式传输各区块。刷新单个区块时只启动选中的渲染。每次请求都会重新执行服务端 `resolve`。多种布局可通过 `resolveLayout({ path, url, clientEntry })` 选择，首访与切换使用相同布局。

从 A 切到 B 时，在宿主把 B 的首个区块交给 React 前，调用 `root.refreshSlot(0)` 会取消去 B 的导航并刷新 A。交付后，同一个调用就会刷新 B 的第一个区块，无需等待浏览器绘制。即使 B 的其他区块还在加载，刷新也可以完成。局部结果会保留在 B 上，随后到达的整页数据仍可更新其他区块。

宿主按目标页的区块顺序读取各清单的 `styles`，同一 URL 同时只有一份样式表生效。省略 `styles` 或写 `[]` 表示该构建无需挂载样式，其他公开资源仍可按 URL 获取。导航和局部刷新会并行准备 CSS 和解码 Flight。每个区块只等待自己的根视图和所需样式，React 提交该视图时才切换样式。整页切换时，页面语言也随视图提交。应用无需预先加载其他版本的 CSS。

调整样式顺序时，能用 `moveBefore()` 保留样式表的浏览器直接移动原节点。缺少该方法或识别为 Chromium 154 之前的版本时，宿主会提前在目标位置准备备用节点。禁用 CSS 缓存可能产生额外请求，等待期间原样式继续生效。排查时查看计算样式和 `link.sheet.media.mediaText`，宿主会保留加载时的 `media` 属性。

`navigate()` 和 `refreshSlot()` 的 Promise 在对应响应完整、必需 CSS 就绪且根视图交给 React 后完成，实际绘制可能更晚。必需样式加载失败会拒绝该 Promise，按下面的范围恢复视图和样式。后续调用可以重新请求失败的样式。

局部刷新失败时，只回退当前区块，优先显示它先前成功刷出的结果，其次显示该区块最新的整页视图。如果 B 的整页请求在完成前失败、取消或被取代，宿主撤回 B 的视图，并取消 B 上仍在进行的刷新。布局准备期间的取消也会保留有效页面的内容、标题和样式。导航与刷新分别等待自己的请求完成。路由器可以给每次调用传入 `signal`，浏览器入口支持无原生 `AbortSignal.any()` 的环境。Chrome 115 实测覆盖水合、沿用初始映射的页面导航和局部刷新，以及在途导航取消。同一文档需要扩充模块映射时，浏览器须支持追加 import map。应用退出时调用 `root.unmount()`。 [双构建和两种传输的真实浏览器示例](https://github.com/cevio/ainess/blob/main/packages/rsc-host/test/browser.integration.js)

组件内的交互初始化可用 effect，表单调用按引用所属构建分派。
