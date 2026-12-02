# @ainess/rsc-client

把 HTTP Controller 中的 `renderPage(request, <Page />)` 构建成独立 RSC 页面。应用提供业务数据、权限和一个共享布局。现有 HTTP Controller 根据文件名提供实际 URL，页面响应由 RSC 宿主写入。 [首版设计](../../docs/ainess-web-v1.md)

## 构建

宿主应用安装 `@ainess/rsc-client`、`@ainess/rsc`、`@ainess/http`、Cordis 和版本匹配的 `react`、`react-dom`、`react-server-dom-webpack`。生成的服务端入口从宿主的依赖中解析 `@ainess/rsc` 和 React 运行时。

```js
import { buildWeb } from '@ainess/rsc-client/build'

await buildWeb({
  root: process.cwd(),
  outputDir: './release',
  layout: 'src/web/layout.tsx',
  moduleId: 'shop',
  buildId: 'release-001',
})
```

| 参数 | 含义 |
| --- | --- |
| `root?` | 应用目录，默认为当前工作目录。 |
| `outputDir` | 绝对路径或相对于 `root` 的新目录，父目录需要已存在。 |
| `controllers?` | Controller 目录，默认 `src/controllers`。 |
| `layout` | 默认导出客户端兼容 React 组件的布局模块，接收 `children`。支持 `memo()` 等 React 组件包装形式。 |
| `publicDir?` | 静态文件目录，默认 `public`。布局样式可以从该目录挂载，页面组件继续使用 RSC 构建的样式。 |
| `moduleId`、`buildId` | 使用 RSC 的模块和构建标识符。一个发布目录对应一个构建。 |
| `signal?` | 已取消时拒绝启动。取消阻止提交本次构建并清理暂存目录。 |

构建返回 `WebManifest`，同样的清单写入 `web-manifest.json`。产物包含 Controller ESM、命名 RSC 入口、服务端布局、浏览器水合入口和共享 React。若应用提供 `public/`，其中的文件按根相对路径公开。文件 URL 支持用 `encodeURIComponent()` 逐段编码空格、中文等字符。默认 HTTP 路由配置下，文件名中的分号用字面形式，`%3B` 由 HTTP 路由按原有规则处理。构建拒绝文件路径中的 `*`、`?`、`#`，`/_ainess/` 用于框架资源。RSC 构建自身的模块与样式继续由 RSC 清单控制。保留发布目录版本，重新发布用新目录和构建 ID。构建和启动使用相同的生产或开发模式，部署时确保应用的外部依赖从产物目录可解析。

`src/controllers/products/[id].controller.tsx` 对应 `/products/:id`。直接导入本地服务端组件，随后在 Controller 中计算它的 props。

```tsx
import { defineController } from '@ainess/http'
import type { HttpControllerModule } from '@ainess/http/controllers'
import { renderPage } from '@ainess/rsc-client'
import ProductDetail from '../../pages/ProductDetail.js'

const controller: HttpControllerModule = () => ({
  method: 'GET',
  middlewares: [defineController((request, { params }) => {
    if (!params.id) return request.throw(404)
    return renderPage(request, <ProductDetail id={params.id} />)
  })],
})

export default controller
```

构建器在 JSX 转换前识别对 `renderPage` 导入绑定的直接调用，支持导入别名和命名空间成员写法。请在 Controller 中直接调用该绑定。编译器支持静态导入的 JSX 根、属性和展开表达式。页面数据由 Controller 在收到请求后计算。用 props 传递可由渲染传输承载的数据，Micro 的输入和上下文必须是 JSON 值。页面元素放在页面组件内。直接调用中的页面根无法静态解析，或者在属性、展开表达式及子节点中嵌套 JSX 时，构建器会报告文件和源码位置。编译后的 Controller 工厂只在装配时执行。

页面根也可以通过模块重新导出。渲染器加载发布产物时会校验实际导出值，接受 `memo()` 等可渲染的组件包装，遇到客户端引用、Server Function 引用或非组件值时会报告导出位置并拒绝就绪。

## 启动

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

`rscClient(options)` 返回名为 `rsc-client` 的 Cordis 插件并依赖 `http`。应用可以通过 `inject` 为 Controller 工厂声明其它服务。网站插件在就绪前加载浏览器和公开资源，等待本地 Worker，然后调用既有 HTTP Controller 加载器。同批编译目录由这个插件一次性安装。根应用通过 `start()` 等待就绪，通过 `stop()` 排空监听并释放网站拥有的资源。

`httpListener` 可以接入 `httpNext({ routing: 'koa-first', ...options })`。已注册的 RSC 页面由 Controller 处理，未命中的请求可以交给 Next。 [同端口示例](../framework/README.md#在同一端口接入-rsc)

- `directory` 指向完整的构建发布。`title` 和 `lang` 可选，用于文档元数据。
- `context(request)` 可选，用于传递本次渲染的服务端上下文，默认 `null`。请求 URL、权限和页面 props 由 Controller 决定。
- `renderer` 可选。提供 Worker、Micro 或其他 `RscRenderer` 时，由应用持有该实例并关闭。插件默认启动一个本地 Worker。
- `action` 和 `functions` 可选。使用 `RscHostActions` 配置函数端点和授权，可指定已有函数调用器，或在默认 Worker 模式使用发布的函数。
- `signal` 可选，允许调用者取消启动，包括布局和 Controller 导入等待。应用回滚或依赖撤除也会结束本次装配并释放资源。依赖恢复后仍挂载的插件可以重新装配。Node 可以继续已经开始的模块求值。

`renderPage(request, <Page />)` 返回 `Promise<void>`，从而保留写入的 HTTP 响应。普通请求输出流式 HTML，正文先到，脚本和水合数据随后到达。请求显式接受 `application/vnd.ainess.rsc-navigation.v1` 时，Controller 可以通过同一调用返回 Flight。本阶段浏览器链接沿用原生页面导航。站内历史、网站 404 与跳转协议在后续阶段接入。

## 验证

在仓库根目录安装依赖并构建，然后运行以下命令。

```sh
pnpm --filter @ainess/rsc-client... run build
node --test 'packages/rsc-client/test/*.test.js'
pnpm --filter @ainess/rsc-client run test:integration
```

[两页示例](test/fixtures/shop/) 使用实际 GET Controller、注入的商品服务和同一份共享布局。集成测试在生产模式构建产物，启动本地监听器，用 Chromium 验证 SSR 源码、公开资源和两页的水合交互。
