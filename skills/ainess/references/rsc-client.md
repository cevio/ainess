# @ainess/rsc-client

选择本包在 HTTP Controller 中用 `renderPage(request, <Page />)` 提供网站页面。Controller 工厂、依赖注入和 URL 由现有 HTTP 包装配。构建输出命名页面入口、共享布局、浏览器脚本和网站清单。 [使用手册](https://github.com/cevio/ainess/blob/main/packages/rsc-client/README.md)

在应用中安装 `@ainess/rsc-client`、`@ainess/rsc`、`@ainess/framework`、`@ainess/http`、Cordis、React、React DOM 和版本匹配的 `react-server-dom-webpack`。发布入口从应用的依赖中解析 `@ainess/rsc` 和 React 运行时。应用在 `src/controllers/` 维护 TSX Controller，在 `src/web/layout.tsx` 默认导出接收 `children` 的布局组件。

```js
import { buildWeb } from '@ainess/rsc-client/build'

await buildWeb({
  layout: 'src/web/layout.tsx',
  outputDir: './release',
  moduleId: 'shop',
  buildId: 'release-001',
})
```

使用同一模式运行构建和服务端。构建目录需要能解析应用外置的依赖。启动时在 HTTP 监听前装配网站插件。

```js
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { rscClient } from '@ainess/rsc-client'

export default defineApp({
  plugins: { http: use(http), site: use(rscClient({ directory: './release' })) },
  entries: { listener: use(httpListener, { host: '127.0.0.1', port: 3000 }) },
})
```

在 `*.controller.tsx` 里直接导入本地页面组件。从 `@ainess/rsc-client` 导入 `renderPage`，在请求中计算属性并 `return renderPage(request, <Page />)`。例如，`products/[id].controller.tsx` 对应 `/products/:id`，详情数据根据 `params.id` 查询。页面定义和权限仍由应用控制。 [现有 Controller 写法](https://github.com/cevio/ainess/blob/main/packages/http/README.md#按目录装配-controller)

网站固定使用同一份布局。首屏 HTML 流结束后，浏览器用发布目录中的入口水合。GET Controller 也支持显式 Flight 请求。标准应用入口用框架的 `stop()` 释放监听和网站自有 Worker，应用注入的渲染器由其持有者清理。 [RSC 装配](rsc.md) · [宿主渲染入口](rsc-host.md)

也可用同一 `httpListener` 接入 `httpNext()`，由 HTTP Controller 提供命中的 RSC 页面，由 Next 处理其余路由。 [同端口示例](https://github.com/cevio/ainess/blob/main/packages/framework/README.md#在同一端口接入-rsc)
