# @ainess/rsc-client 首版方案

本文记录首版设计及当前实施进度。当前阶段已打通 Controller 构建、流式 SSR、Flight 响应与浏览器水合。现有安装方式、选项和验证命令见 [使用手册](../packages/rsc-client/README.md)。

首版让应用在 HTTP Controller 里写 `renderPage(request, <Page />)`。网站构建器自动准备页面入口，HTTP Controller 注册 URL，RSC 宿主根据请求发送首屏 HTML 或页面更新数据。开发者负责业务数据、权限、页面内容和布局。

## 应用目录

```text
shop/
├── ainess.config.mjs                # 装配 HTTP、网站和商品服务
├── src/
│   ├── controllers/
│   │   ├── index.controller.tsx      # GET /
│   │   └── products/
│   │       └── [id].controller.tsx  # GET /products/:id
│   ├── pages/
│   │   ├── Home.tsx                 # 首页内容
│   │   └── ProductDetail.tsx        # 详情页内容
│   ├── web/
│   │   └── layout.tsx               # 共用页头、导航和页脚
│   └── services/
│       └── products.ts              # 商品查询
└── public/
    └── logo.svg
```

- `controllers/` 决定 HTTP 路由。访问 `/products/42` 时，HTTP 把 `42` 作为 `params.id` 传给详情 Controller。Controller 工厂、参数校验、中间件和依赖注入沿用现有接口。
- `pages/` 组织页面组件。组件通过 Controller 里的 JSX 引用进入网站构建。
- `web/layout.tsx` 由构建配置指定，接收 `children`。服务端 SSR 和浏览器水合使用同一个布局模块。需要由服务端计算的业务内容可以放在 RSC 页面中。
- `public/` 放应用自己的公开静态文件。页面所用的 RSC 客户端模块和样式继续使用构建清单中的公开资源。

[HTTP Controller 文件装配](../packages/http/README.md#按目录装配-controller) · [RSC 宿主资源与布局](../packages/rsc-host/README.md#挂载选项)

## Controller 写法与自动注册

商品详情 Controller 的示例如下。登录判断和商品读取属于应用。

```tsx
import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'
import { renderPage } from '@ainess/rsc-client'
import ProductDetail from '../../pages/ProductDetail.js'
import { findPublicView } from '../../services/products.js'

const controller: HttpControllerModule = () => ({
  method: 'GET',
  middlewares: [
    defineController(async (request, { params }) => {
      const product = await findPublicView(params.id)
      if (!product) return request.throw(404)
      return renderPage(request, <ProductDetail product={product} />)
    }),
  ],
})

export default controller
```

构建和运行的分工如下。

1. **构建网站。** `buildWeb()` 在转换 JSX 之前识别 Controller 从 `@ainess/rsc-client` 导入的 `renderPage()`，解析 JSX 根组件的静态导入，按组件来源和导出生成入口标识。扫描阶段读取源码，Controller 工厂在应用启动时由 HTTP 装配执行。
2. **生成产物。** `buildWeb()` 生成页面入口适配代码，将它作为命名入口交给现有 `buildRscModule()`。适配代码把 RSC 入口的 `input` 交给组件作为 props。Controller 中的调用编译为传递已生成的入口引用和请求时求出的 props，Controller 本身输出为 `.controller.js`。构建还生成共享布局的浏览器入口和页面清单。
3. **启动网站。** `rscClient()` 在启动时准备 RSC 构建、渲染器、公开资源和浏览器入口，再由 HTTP 注册编译后的 GET Controller。每个 GET 只在 HTTP 中注册一次。首版可以用本地 Worker 启动，部署方可通过公共渲染契约装配 Micro。
4. **处理请求。** Controller 读取参数、校验权限并查询数据，再调用页面函数。渲染函数根据请求选择响应格式，将流交给现有 HTTP 响应。页面 helper 完成后返回 `void`，让 `defineController()` 保留已设置的响应。请求断开时沿现有取消信号释放本次渲染。

首版支持直接导入、可静态定位的服务端页面组件。业务 props 在每次请求时计算，数据要符合所选渲染传输的契约，Micro 使用 JSON 值。无法静态解析的页面根组件在构建时报告源码文件和调用位置。需要鉴权的数据通过现有服务端请求上下文传递，页面 props 只携带该页面可使用的数据。

[RSC 命名入口](../packages/rsc-build/README.md#函数接入) · [RSC 运行与传输](../packages/rsc/README.md) · [Controller 响应契约](../packages/http/README.md#路由和-controller)

### 自动生成的页面清单

下面节选 `web-manifest.json` 的主要字段。入口标识由构建器按组件来源和导出计算。完整清单还声明运行模式、产物相对路径、客户端和公开资源及浏览器导入映射。

```json
{
  "version": 1,
  "build": { "moduleId": "shop", "buildId": "release-001" },
  "layoutId": "root",
  "assetBase": "/_ainess/web/shop/release-001",
  "clientEntry": "/_ainess/web/shop/release-001/client/site.js",
  "pages": [
    { "path": "/", "entryId": "page-a01" },
    { "path": "/products/:id", "entryId": "page-b02" }
  ]
}
```

页面清单记录 Controller 路径对应的页面入口、布局和浏览器资源。路径来自同一套 Controller 文件路由约定，实际请求匹配由 HTTP 完成。动态参数值只存在于请求中。清单里的构建身份指向现有的 RSC 产物清单，后者继续负责公开文件、样式和函数引用。浏览器入口只需要导航和渲染所用的公开信息。

## 已实现的 HTML 与 Flight

同一个 GET 可以返回两种响应。直接访问和刷新通常请求 HTML，正文先发，脚本和水合数据随后发。显式设置 `Accept: application/vnd.ainess.rsc-navigation.v1` 时，宿主按页面导航协议流式输出 Flight。浏览器链接当前沿用原生页面导航。Controller 可以使用 HTTP 的 `request.throw(404)`、`request.redirect()` 和状态码处理普通 HTTP 响应。

## 站内导航、404 与跳转的后续设计

后续阶段由 `@ainess/rsc-client` 接管站内链接与浏览器历史。页面切换发送明确的 Flight `Accept`，更新共享布局内的页面区域。局部刷新另带区块索引。计划提供 `notFound()`、`redirect()` 和可选的 `web/not-found.tsx`，行为如下。

| 应用处理结果 | HTML 请求 | 整页 Flight 请求 |
| --- | --- | --- |
| `renderPage(request, <Page />)` | HTTP 200，流式输出页面。正文先发，脚本和水合数据随后发。 | HTTP 200，流式输出页面 Flight，更新共享布局内的页面区域。 |
| `notFound(request)` | HTTP 404，输出共享布局内的 404 页面。 | HTTP 404，响应体是约定的页面 Flight。浏览器提交该页面，地址栏保留目标 URL。 |
| `redirect(request, '/login')` | HTTP 302，通过 `Location` 交给浏览器跳转。 | HTTP 200，使用专用响应类型发送包含目标地址的跳转消息。网站导航接着请求目标页，历史记录只提交最终地址。 |

### 404

Controller 在开始输出正文前调用 `notFound()`。例如，详情路由已匹配，但商品查询没有找到记录。网站范围内找不到 GET 路由时，通过现有 HTTP `onRouteMiss` 接入同一份 404 页面。网站回退的适用范围由装配配置限定，API 和资源请求有各自的错误处理。

浏览器只将符合页面导航协议的 404 Flight 提交为页面。普通 HTTP 错误、格式错误或流中断沿用导航失败处理。局部刷新遇到 404 时按区块失败处理，让其它区块保留各自的视图和交互状态。正文开始后出现的渲染错误由现有流式错误处理，HTTP 状态在响应头发送后已经确定。

### 跳转

GET Controller 通过 `redirect()` 表达登录跳转、旧地址迁移等业务结果。首版只处理同源目标，浏览器限制连续跳转次数。网络错误或跳转循环终止当前导航，地址栏和页面按导航失败规则处理。

Flight 跳转消息使用独立响应类型和有界 JSON，携带目标地址。普通 HTTP 302 在脚本使用 `fetch()` 手动处理时会得到无法读取 `Location` 的响应，因此站内导航使用明确的跳转消息。HTML 和 Flight 响应沿用 `Vary: Accept`，区块请求继续区分区块头，动态页面和导航控制响应采用 `no-store`。

[现有 HTTP 路由回退](../packages/http/README.md#监听与适配器) · [现有 RSC 导航协议](../packages/rsc-host/README.md#切换页面与刷新区块) · [Fetch 重定向规则](https://fetch.spec.whatwg.org/#concept-request-redirect-mode)

## 包职责与改动范围

| 包 | 首版职责 |
| --- | --- |
| `@ainess/rsc-site-build` | 提供构建期的 `buildWeb()`，识别 Controller TSX，生成页面清单、命名入口适配代码和浏览器水合入口。 |
| `@ainess/rsc-client` | 提供运行期的 `rscClient()` 与 `renderPage()`，从发布目录装配页面。站内导航、`notFound()` 与 `redirect()` 属于后续阶段。 |
| 修改 `@ainess/rsc-host` | 把页面响应的准备和写入开放为可由 Controller 调用的能力，复用现有构建校验、流式 SSR、资源、Flight 与取消逻辑。现有 `mountRscHost()` 继续提供自动注册入口，与 Controller 调用共用渲染实现。404 页面 Flight 和跳转消息由后续接收端支持。 |
| 复用 `@ainess/http`、`@ainess/loader` | 使用现有 Controller 装配、路由规则、参数校验、请求上下文和路由回退。 |
| 复用 `@ainess/rsc-build`、`@ainess/rsc` | 使用现有命名入口构建、产物校验、React 运行时、Worker 与 Micro 契约。网站构建器生成现有构建函数所需的入口。 |
| 复用 `@ainess/framework`、`@ainess/app-start` | 通过 Cordis 装配网站和应用服务。生成应用用 `ainess-start` 启动生产配置。 |

新增包的手册、工程指引和仓库索引在实现时按 [仓库文档约定](../AGENTS.md#包文档) 一起补齐。

## 实施顺序和验收

1. **Controller 渲染已接通。** 首页和商品详情的 TSX 生成 RSC 入口，由真实 GET Controller 调用公共宿主入口。可验证部署产物启动、动态参数解析、SSR、水合、Flight 和公开资源。
2. **再接通站内导航。** 验证首页到详情、直接打开详情、刷新、前进和后退。对同一个 URL 分别发送 HTML 和 Flight 请求，检查两种媒体类型、页面内容和共享布局。验证普通 GET API 继续走自身 Controller。
3. **验证失败和跳转。** 覆盖商品不存在、网站路径未登记、登录跳转、跳转循环、局部刷新失败、网络中断和取消。核对 HTTP 状态、页面内容、最终 URL、历史记录及上游流清理。
4. **最后核对构建边界。** 验证编译后的 Controller 能在生产环境加载，生成入口与版本匹配。不能静态解析的 JSX 调用在构建时给出可定位的错误。

首版交付一份能在生产环境运行的两页网站示例。嵌套布局、保留状态的热更新、预取、共享缓存和静态预渲染在这条链路稳定后再设计。
