# @ainess/rsc-client

本包在 HTTP 上运行已构建的 RSC 网站。应用提供 Controller、页面组件和共享布局，HTTP 根据 Controller 文件名注册实际 URL，RSC 宿主写入 HTML 或 Flight。 [首版设计](../../docs/ainess-web-v1.md)

## 构建

应用在开发依赖中安装 `@ainess/rsc-site-build`，从该包导入 `buildWeb()` 和 `BuildWebOptions`。旧入口 `@ainess/rsc-client/build` 的 `buildWeb()` 调用会拒绝并给出安装和导入指引。Controller 继续从本包导入 `renderPage`。 [构建手册](../rsc-site-build/README.md) · [可复制的两页站点](../../skills/ainess/samples/rsc-site/README.md)

## 启动

宿主应用安装 `@ainess/framework`、`@ainess/rsc-client`、`@ainess/rsc`、`@ainess/http`、Cordis 和版本匹配的 `react`、`react-dom`、`react-server-dom-webpack`。生成的服务端入口从宿主依赖解析 `@ainess/rsc` 和 React 运行时。构建和启动使用相同的生产或开发模式。

| 装配方式 | 在 `plugins` 中安装 | 文档元数据来源 |
| --- | --- | --- |
| [固定参数](#固定参数装配) | `use(rscClient(options))` | 应用提供 `title` 和 `lang` |
| [配置中心](#从配置中心更新文档元数据) | `use(rscClientFromConfig({ namespace, paths }), options)` | YAML 提供 `title` 和 `lang`，应用可覆盖 |

### 固定参数装配

从主入口 `@ainess/rsc-client` 导入 `rscClient()`，在代码中指定发布目录和元数据。将以下配置保存为 `ainess.config.mjs`。

```js
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { rscClient } from '@ainess/rsc-client'

export default defineApp({
  plugins: [
    use(http),
    use(rscClient({ directory: './release', title: '商城', lang: 'zh-CN' })),
  ],
  entries: [
    use(httpListener, { host: '127.0.0.1', port: 3000 }),
  ],
})
```

`rscClient(options: WebOptions)` 返回名为 `rsc-client` 的 Cordis 插件并依赖 `http`。应用可以通过 `inject` 为 Controller 工厂声明其他服务。名单省略时为空，提供名单时每个位置须为非空服务名，配置错误在创建插件时以 `TypeError` 报告。网站插件在就绪前加载浏览器和公开资源，等待本地 Worker，然后调用既有 HTTP Controller 加载器。同批编译目录由这个插件一次性安装。根应用通过 `start()` 等待就绪，通过 `stop()` 排空监听并释放网站拥有的资源。

启动时校验站点的本地 RSC 产物，将句柄交给 HTTP 宿主和默认渲染 Worker。解析到同一个 `@ainess/rsc` 模块实例时复用一次验件结果。HTTP 宿主解析到另一实例时按目录重新验件。Controller 文件路径投影与静态资源 URL 匹配由 HTTP 提供。`web-manifest.json` 的 `pages[].path` 记录构建时的路由投影，访问 URL 由运行时装配的 Controller 注册。

资产须解析为各自发布子目录内的普通文件。浏览器构建资产属于 `client/`，应用公开资产属于 `public/`。符号链接指向各自子目录之外时，站点启动失败。

在同一个 Node.js 运行环境中，网站插件和编译后的 Controller 可以解析到同版本 `@ainess/rsc-client` 的不同安装。页面按当前 HTTP 请求和构建查找，中间件处理结束后释放本次请求的页面登记。

`httpListener` 可以接入 `httpNext({ routing: 'koa-first', ...options })`。已注册的 RSC 页面由 Controller 处理，未命中的请求可以交给 Next。 [同端口示例](../framework/README.md#在同一端口接入-rsc)

- 必填的 `directory` 是完整发布目录的字符串路径，相对路径以进程工作目录为准。用 `title` 和 `lang` 分别设置文档标题和语言。对应字段省略时，HTML 省略 `<title>` 或 `lang` 属性。
- `context(request)` 可选，用于传递本次渲染的服务端上下文，默认 `null`。请求断开或网站卸载时结束本次等待。回调抛出的独立错误仍交给 HTTP 处理。请求 URL、权限和页面 props 由 Controller 决定。
- `renderer` 可选。提供 Worker、Micro 或其他 `RscRenderer` 时，由应用持有该实例并关闭。插件默认启动一个本地 Worker。
- `action` 和 `functions` 可选。提供 `RscHostActions` 时会挂载 Server Functions 的 POST 端点并在读取请求体前调用授权。默认 Worker 可提供函数调用器，也可传入由应用管理的 `functions`。 [函数端点、授权及请求体限制](../rsc-host/README.md#挂载选项)
- `signal` 可选，允许调用者取消启动，包括布局和 Controller 导入等待。应用回滚、上级插件配置更新替换旧装配或依赖撤除时，网站结束本次装配的等待并释放资源。与取消同时发生的独立启动错误仍从装配传播。依赖恢复后仍挂载的插件可以重新装配。Node 可以继续已经开始的模块求值。

`renderPage(request, <Page />)` 返回 `Promise<void>`，从而保留写入的 HTTP 响应。Controller 和它打包的本地中间件都可以发起这个调用。普通请求输出流式 HTML，正文先到，脚本和水合数据随后到达。请求显式接受 `application/vnd.ainess.rsc-navigation.v1` 时，Controller 可以通过同一调用返回宿主封装的导航 Flight。生成的浏览器入口使用原生链接导航。需要应用路由器主动切换页面或刷新区块时，从宿主的浏览器入口接入。 [浏览器导航接口](../rsc-host/README.md#切换页面与刷新区块)

`buildWeb()` 将 JSX 调用编译为生成的页面引用和 props。JSX 没有属性时仍会传空对象。生成调用缺少 props 时返回 `TypeError`。

### 发布目录和加载器

运行时读取 `web-manifest.json`，加载发布中的 `layout.mjs` 默认组件，并委托 HTTP Loader 递归装配 `controllers/` 中的 `*.controller.js` 和 `*.controller.mjs`。构建器生成这些文件。编写源码时，Controller 文件默认导出同步工厂，返回一项或多项 `{ method, middlewares }`。布局默认导出接收 `children` 的组件，页面以本地组件导入并传给 `renderPage(request, <Page />)`。运行时还验证 `rsc/` 构建和对应的公开资源。路由冲突、缺少或不合法的布局、资源越界和版本不匹配都会在插件就绪前报错。编译后的 Controller 调用 `renderPage()` 时，由插件选择本次请求对应的构建。 [站点源码文件和完整示例](../rsc-site-build/README.md#源码文件) · [HTTP Controller 文件路由](../http/README.md#按目录装配-controller)

## 从配置中心更新文档元数据

使用[固定参数示例](#固定参数装配)的同一份 `./release` 发布目录。应用额外安装可选 peer `@ainess/config-center-client`，示例连接 `127.0.0.1:9910` 的配置中心。将样例写入配置目录的 `site.config.yaml`，`site` 是命名空间，`metadata` 是订阅路径。 [启动配置中心](../config-center-server/README.md#启动)

```yaml
metadata:
  title: 商品目录
  lang: zh-CN
```

将以下配置保存为 `ainess.config.mjs`。

```js
import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { rscClientFromConfig } from '@ainess/rsc-client/config-center'

export default defineApp({
  plugins: [
    use(configCenter({ address: { host: '127.0.0.1', port: 9910 } })),
    use(http),
    use(rscClientFromConfig({ namespace: 'site', paths: [['metadata']] }), {
      directory: './release',
      title: '商城',
    }),
  ],
  entries: [
    use(httpListener, { host: '127.0.0.1', port: 3000 }),
  ],
})
```

`rscClientFromConfig({ namespace, paths })` 返回 Cordis 插件，使用 `use()` 或 `ctx.plugin()` 的第二个参数提供 `directory` 和其他本地选项。配置中心只接受 `title` 和 `lang` 两个字符串字段。本地值优先，`undefined` 沿用 YAML，两处都省略时沿用固定参数入口的默认行为。示例的标题由代码指定，语言由 YAML 更新。`directory`、`inject`、`context`、`renderer`、`functions`、`action` 和 `signal` 由应用提供。发布新版本时构建新的发布目录，再由部署切换运行实例。

站点在首份有效配置就绪后复用固定参数入口的装配逻辑。首份配置校验失败会使启动失败。`applyWithConfig()` 验证更新并刷新文档元数据。请求进入站点的页面登记时获取快照，后续 Controller 和页面渲染沿用该快照。校验失败会报告错误并保留当前值。更新复用当前 Worker、路由和 HTTP 监听。依赖撤除或停机时释放订阅及站点装配。固定参数应用可直接使用 `rscClient(options)`。 [配置中心客户端](../config-center-client/README.md)

## 网站清单

`@ainess/rsc-client/manifest` 提供发布端与运行端共享的网站清单契约。

| 接口 | 入参、结果与使用时机 |
| --- | --- |
| `WEB_MANIFEST` | 清单文件名 `web-manifest.json`，供构建器写入和运行端读取。 |
| `parseWebManifest(value: unknown): WebManifest` | 读取清单后校验构建标识、运行模式、页面、资产和 import map。格式错误时抛出 `TypeError`。页面列表至少包含一个完整条目，资产路径必须可按 Unicode 逐段编码。 |
| `webAssetBase(moduleId, buildId): string` | 用模块和构建标识拼出浏览器资产基址 `/_ainess/web/<moduleId>/<buildId>`。 |
| `encodeWebAssetPath(path): string` | 逐段编码已知的相对路径，保留斜线路径分隔符，供应用生成资源 URL。 |
| `webMode(): 'production' \| 'development'` | 检查当前 `NODE_ENV`，显式为 `production` 时返回生产模式，其余返回开发模式。 |

`WebManifest` 由主入口和 `/manifest` 导出。`version` 是清单格式版本，`build` 是 `{ moduleId, buildId }`，`mode` 是构建使用的 React 模式。`layoutId`、`controllerDirectory`、`layoutEntry`、`rscDirectory` 分别标识根布局和发布目录中的三个固定入口。`assetBase`、`clientEntry`、`clientAssets`、`publicAssets` 和 `importMap.imports` 描述浏览器入口、可公开的文件及模块映射。`pages` 的 `{ path, entryId }` 将文件路由投影关联至 RSC 入口。

旧子入口 `@ainess/rsc-client/build` 的 `buildWeb(options?): Promise<never>` 会直接拒绝并提示迁移。编译应用改从 `@ainess/rsc-site-build` 调用。 [构建参数](../rsc-site-build/README.md#构建)

## 验证

在仓库根目录安装依赖并构建，然后运行以下命令。

```sh
pnpm --filter @ainess/rsc-site-build... run build
node --test 'packages/rsc-client/test/*.test.js'
pnpm --filter @ainess/rsc-client run test:integration
```

[两页示例](test/fixtures/shop/) 使用实际 GET Controller、注入的商品服务和同一份共享布局。集成测试在生产模式构建产物，启动本地监听器，用 Chromium 验证 SSR 源码、公开资源和两页的水合交互。
