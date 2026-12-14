# @ainess/rsc-client

选择本包在 HTTP Controller 中用 `renderPage(request, <Page />)` 提供已构建的网站页面。Controller 工厂、依赖注入和 URL 由现有 HTTP 包装配。通过 `rscClient({ directory, inject })` 添加工厂的其他依赖，名单中的每个位置须为非空服务名。 [使用手册](https://github.com/cevio/ainess/blob/main/packages/rsc-client/README.md)

网站插件和编译后的 Controller 可以在同一个 Node.js 运行环境中解析到同版的不同安装。页面查找使用当前 HTTP 请求和构建，中间件处理结束时释放本次登记。

在应用中安装 `@ainess/rsc-client`、`@ainess/rsc`、`@ainess/framework`、`@ainess/http`、Cordis、React、React DOM 和版本匹配的 `react-server-dom-webpack`。发布入口从应用的依赖中解析 `@ainess/rsc` 和 React 运行时。应用在 `src/controllers/` 维护 TSX Controller，在 `src/web/layout.tsx` 默认导出接收 `children` 的布局组件。

开发依赖安装 `@ainess/rsc-site-build`，从该包导入 `buildWeb()` 生成 `./release`。旧入口 `@ainess/rsc-client/build` 的相同函数会拒绝并提供迁移指引。发布方和运行端可从 `@ainess/rsc-client/manifest` 读取及验证网站清单，页面列表须有完整条目，资产路径须能逐段编码。使用同一模式运行构建和服务端，构建目录需要能解析应用外置的依赖。启动时在 HTTP 监听前装配网站插件。 [可复制的两页站点](../samples/rsc-site/README.md) · [构建选项](rsc-site-build.md)

```js
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { rscClient } from '@ainess/rsc-client'

export default defineApp({
  plugins: [use(http), use(rscClient({ directory: './release' }))],
  entries: [use(httpListener, { host: '127.0.0.1', port: 3000 })],
})
```

在 `*.controller.tsx` 里直接导入本地页面组件。从 `@ainess/rsc-client` 导入 `renderPage`，在请求中计算属性并 `return renderPage(request, <Page />)`。例如，`products/[id].controller.tsx` 对应 `/products/:id`，详情数据根据 `params.id` 查询。页面定义和权限仍由应用控制。 [现有 Controller 写法](https://github.com/cevio/ainess/blob/main/packages/http/README.md#按目录装配-controller)

多个 Controller 也能导入同一个本地中间件，在中间件内保留导入绑定的直接 `renderPage` 调用。构建器把共享页面登记到可达路由。 [站点构建语法](rsc-site-build.md)

网站固定使用同一份布局。首屏 HTML 流结束后，浏览器用发布目录中的入口水合。GET Controller 也支持显式 Flight 请求。上级插件更新替换正在启动的网站时，旧装配停止等待其布局和 Controller 导入。标准应用入口用框架的 `stop()` 释放监听和网站自有 Worker，应用注入的渲染器由其持有者清理。 [RSC 装配](rsc.md) · [宿主渲染入口](rsc-host.md)

请求断开或网站 Fiber 卸载时结束对可选 `context(request)` 的等待，回调抛出的独立错误交给 HTTP。网站安装选项中的 `signal` 只管理启动。取消与独立启动错误同时发生时，装配仍传播该错误。

网站插件与 HTTP 宿主解析到同一 `@ainess/rsc` 模块实例时复用一次验件结果。宿主解析到另一实例时按发布目录重新验件。

构建发布中的浏览器资产和应用公开资产分别位于 `client/` 和 `public/`，资产的真实路径须在各自子目录内。`buildWeb()` 从 JSX 生成页面引用和 props。生成调用缺少 props 时，运行期的 `renderPage()` 以 `TypeError` 拒绝。

也可用同一 `httpListener` 接入 `httpNext()`，由 HTTP Controller 提供命中的 RSC 页面，由 Next 处理其余路由。 [同端口示例](https://github.com/cevio/ainess/blob/main/packages/framework/README.md#在同一端口接入-rsc)

## 配置中心

安装 `@ainess/config-center-client`。在已启动的配置中心目录创建 `site.config.yaml`，内容为 `metadata: { title: 商品目录, lang: zh-CN }`。上例保留 HTTP 插件和监听器，导入以下入口，并使用 `plugins` 中的装配。

```js
import { configCenter } from '@ainess/config-center-client'
import { rscClientFromConfig } from '@ainess/rsc-client/config-center'

const plugins = [
  use(configCenter({ address: { host: '127.0.0.1', port: 9910 } })),
  use(http),
  use(rscClientFromConfig({ namespace: 'site', paths: [['metadata']] }), {
    directory: './release',
    title: '商城',
  }),
]
```

将 `plugins` 交给 `defineApp()`。该插件等待首份有效配置。`use()` 的第二个参数保留发布目录、依赖和回调，也可以补充或覆盖 `title`、`lang`。本地 `undefined` 沿用 YAML。修改配置文件的 `lang` 后重新请求页面，可从 HTML 的 `lang` 验证更新。适配器通过 `applyWithConfig()` 更新元数据，校验失败会报告错误并保留最近的有效值。请求进入站点的页面登记时获取快照，更新复用站点 Worker、路由和 HTTP 监听。应用停止时释放订阅。站点版本仍通过构建新发布目录和部署切换。 [为直连客户端固定配置中心地址](config-center-server.md#为直连客户端固定地址)
