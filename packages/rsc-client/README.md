# @ainess/rsc-client

本包在 HTTP 上运行已构建的 RSC 网站。应用提供 Controller、页面组件和共享布局，HTTP 根据 Controller 文件名注册实际 URL，RSC 宿主写入 HTML 或 Flight。 [首版设计](../../docs/ainess-web-v1.md)

## 构建

应用在开发依赖中安装 `@ainess/rsc-site-build`，从该包导入 `buildWeb()` 和 `BuildWebOptions`。旧入口 `@ainess/rsc-client/build` 的 `buildWeb()` 调用会拒绝并给出安装和导入指引。Controller 继续从本包导入 `renderPage`。 [构建手册与 Controller 示例](../rsc-site-build/README.md)

## 启动

宿主应用安装 `@ainess/rsc-client`、`@ainess/rsc`、`@ainess/http`、Cordis 和版本匹配的 `react`、`react-dom`、`react-server-dom-webpack`。生成的服务端入口从宿主依赖解析 `@ainess/rsc` 和 React 运行时。构建和启动使用相同的生产或开发模式。

```js
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { rscClient } from '@ainess/rsc-client'

export default defineApp({
  plugins: {
    http: use(http),
    site: use(rscClient({ directory: './release', title: '商品目录', lang: 'zh-CN' })),
  },
  entries: {
    listener: use(httpListener, { host: '127.0.0.1', port: 3000 }),
  },
})
```

`rscClient(options)` 返回名为 `rsc-client` 的 Cordis 插件并依赖 `http`。应用可以通过 `inject` 为 Controller 工厂声明其他服务。名单省略时为空，提供名单时每个位置须为非空服务名，配置错误在创建插件时以 `TypeError` 报告。网站插件在就绪前加载浏览器和公开资源，等待本地 Worker，然后调用既有 HTTP Controller 加载器。同批编译目录由这个插件一次性安装。根应用通过 `start()` 等待就绪，通过 `stop()` 排空监听并释放网站拥有的资源。

启动时校验站点的本地 RSC 产物，将句柄交给 HTTP 宿主和默认渲染 Worker。解析到同一个 `@ainess/rsc` 模块实例时复用一次验件结果。HTTP 宿主解析到另一实例时按目录重新验件。Controller 文件路径投影与静态资源 URL 匹配由 HTTP 提供。`web-manifest.json` 的 `pages[].path` 记录构建时的路由投影，访问 URL 由运行时装配的 Controller 注册。

资产须解析为各自发布子目录内的普通文件。浏览器构建资产属于 `client/`，应用公开资产属于 `public/`。符号链接指向各自子目录之外时，站点启动失败。

在同一个 Node.js 运行环境中，网站插件和编译后的 Controller 可以解析到同版本 `@ainess/rsc-client` 的不同安装。页面按当前 HTTP 请求和构建查找，中间件处理结束后释放本次请求的页面登记。

`httpListener` 可以接入 `httpNext({ routing: 'koa-first', ...options })`。已注册的 RSC 页面由 Controller 处理，未命中的请求可以交给 Next。 [同端口示例](../framework/README.md#在同一端口接入-rsc)

- `directory` 指向完整的构建发布。`title` 和 `lang` 可选，用于文档元数据。
- `context(request)` 可选，用于传递本次渲染的服务端上下文，默认 `null`。请求断开或网站卸载时结束本次等待。回调抛出的独立错误仍交给 HTTP 处理。请求 URL、权限和页面 props 由 Controller 决定。
- `renderer` 可选。提供 Worker、Micro 或其他 `RscRenderer` 时，由应用持有该实例并关闭。插件默认启动一个本地 Worker。
- `action` 和 `functions` 可选。使用 `RscHostActions` 配置函数端点和授权，可指定已有函数调用器，或在默认 Worker 模式使用发布的函数。
- `signal` 可选，允许调用者取消启动，包括布局和 Controller 导入等待。应用回滚、上级插件配置更新替换旧装配或依赖撤除时，网站结束本次装配的等待并释放资源。与取消同时发生的独立启动错误仍从装配传播。依赖恢复后仍挂载的插件可以重新装配。Node 可以继续已经开始的模块求值。

`renderPage(request, <Page />)` 返回 `Promise<void>`，从而保留写入的 HTTP 响应。Controller 和它打包的本地中间件都可以发起这个调用。普通请求输出流式 HTML，正文先到，脚本和水合数据随后到达。请求显式接受 `application/vnd.ainess.rsc-navigation.v1` 时，Controller 可以通过同一调用返回 Flight。本阶段浏览器链接沿用原生页面导航。站内历史、网站 404 与跳转协议在后续阶段接入。

`buildWeb()` 将 JSX 调用编译为生成的页面引用和 props。JSX 没有属性时仍会传空对象。生成调用缺少 props 时返回 `TypeError`。

## 网站清单

`@ainess/rsc-client/manifest` 提供发布端与运行端共享的网站清单契约。用 `parseWebManifest(value)` 校验未知值并取得 `WebManifest`，格式错误时抛出 `TypeError`。页面列表至少包含一个完整条目，资产路径必须可按 Unicode 逐段编码。`WEB_MANIFEST` 为清单文件名 `web-manifest.json`。`webAssetBase(moduleId, buildId)` 生成浏览器资产基址，`encodeWebAssetPath(path)` 逐段编码已知的相对文件路径。`webMode()` 根据当前 `NODE_ENV` 返回 `production` 或 `development`。

## 验证

在仓库根目录安装依赖并构建，然后运行以下命令。

```sh
pnpm --filter @ainess/rsc-site-build... run build
node --test 'packages/rsc-client/test/*.test.js'
pnpm --filter @ainess/rsc-client run test:integration
```

[两页示例](test/fixtures/shop/) 使用实际 GET Controller、注入的商品服务和同一份共享布局。集成测试在生产模式构建产物，启动本地监听器，用 Chromium 验证 SSR 源码、公开资源和两页的水合交互。
