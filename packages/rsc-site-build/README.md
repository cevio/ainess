# @ainess/rsc-site-build

在构建环境把 HTTP Controller 中的 `renderPage(request, <Page />)`、共享布局及客户端资产编译成完整站点。应用使用 `@ainess/rsc-client` 加载发布目录，部署环境只需安装运行依赖。产物的 React、React DOM 和 Flight 运行时版本必须与应用兼容。 [网站装配](../rsc-client/README.md)

## 构建

通过代码传入源码目录、布局与目标发布目录。发布后需要从配置中心更新文档标题和语言时，在部署应用装配 `rscClientFromConfig()` 并传入这个发布目录。 [可复制的两页站点与构建脚本](../../skills/ainess/samples/rsc-site/README.md) · [两种网站启动配置](../rsc-client/README.md#启动)

```sh
pnpm add -D @ainess/rsc-site-build
```

```js
import { buildWeb } from '@ainess/rsc-site-build'

await buildWeb({
  root: process.cwd(),
  outputDir: './release',
  layout: 'src/web/layout.tsx',
  moduleId: 'shop',
  buildId: 'release-001',
})
```

唯一公开入口导出 `buildWeb(options: BuildWebOptions): Promise<WebManifest>`、`BuildWebOptions` 和 `WebManifest` 类型。在构建脚本中等待该函数发布完成后，再把新目录交给启动应用。从旧的 `@ainess/rsc-client/build` 迁移时，将构建脚本和类型的导入改到本包。 [WebManifest 字段](../rsc-client/README.md#网站清单)

| 参数 | 含义 |
| --- | --- |
| `root?` | 应用目录，默认为当前工作目录。 |
| `outputDir` | 绝对路径或相对于 `root` 的新目录，父目录需要已存在。 |
| `controllers?` | Controller 目录，相对路径以 `root` 为准，默认 `src/controllers`。使用发布链接时，目录选择沿用 Loader 的根路径解析。 |
| `layout` | 默认导出客户端兼容 React 组件的布局模块，接收 `children`。相对路径以 `root` 为准，支持 `memo()` 等 React 组件包装形式。 |
| `publicDir?` | 静态文件目录，相对路径以 `root` 为准，默认 `public`。布局样式可以从该目录挂载，页面组件也可以使用 RSC 构建的样式。 |
| `moduleId`、`buildId` | 使用 RSC 的模块和构建标识符。一个发布目录对应一个构建。 |
| `retainSsrCssAssets?` | 默认 `false`，发布浏览器样式及其资源，SSR 保留 JavaScript 依赖的文件。需要在 Node 动态读取旧的私有 SSR 样式或 CSS 资源时设置为 `true`。 |
| `signal?` | 取消阻止提交本次构建，已开始的构建工作结束后清理暂存目录。仅由取消导致的失败以原始取消原因拒绝。独立编译诊断和公开资产复制错误按原失败报告。 |

构建返回的 `WebManifest` 同时写入 `web-manifest.json`。产物包含 Controller ESM、命名 RSC 入口、服务端布局、浏览器水合入口和共享 React。站点用同一份模块名单生成 import map 并配置 RSC 浏览器编译。React Compiler 生成的客户端组件通过 `react/compiler-runtime` 与布局共用同一份 React 实例。生成的共享入口用 `'module.exports'` 让 CommonJS 依赖取得该入口默认导出的同一个原生模块对象。其他浏览器依赖按浏览器条件解析并随客户端组件打包，例如 `react-dom/server` 的浏览器实现。

构建时设置 `NODE_ENV=production`，`buildWeb()` 会对 `client/` 下的水合入口、布局、共享 React 和动态分片执行 esbuild 的 `minify`。写入的 `.js` 文件会精简语法、去掉多余空白并缩短局部标识符，保留公开导出和许可声明。页面的 `rsc/browser/` 产物遵循 [RSC 生产构建规则](../rsc-build/README.md#生产浏览器产物)。其他环境保留可读代码。`publicDir` 中的文件始终原样复制。

Controller 和服务端布局都可导入本地 CommonJS 辅助模块。辅助模块用字符串字面量 `require()` 引用外部依赖或 Node 内置模块时，生成的 Node ESM 产物使用原生 `require` 条件加载。应用在部署目录中提供外部依赖。 [Node ESM 组合构建](../rsc-build/README.md#为构建器保留-node-的-commonjs-加载)

若应用提供 `public/`，其中的文件按根相对路径公开。文件 URL 支持用 `encodeURIComponent()` 逐段编码空格、中文等字符。默认 HTTP 路由配置下，文件名中的分号用字面形式，`%3B` 由 HTTP 路由按原有规则处理。构建拒绝文件路径中的 `*`、`?`、`#`，`/_ainess/` 用于框架资源。RSC 构建自身的模块与样式由 RSC 清单控制。

预检发现已有目标时，构建返回 `EEXIST`。同一目标只会保留一个完整的并发发布，后到的构建报告输出冲突。输出目录不能位于 Controller 或静态文件目录下。网站编译、RSC 构建、布局打包和静态文件复制在同一发布的暂存目录完成。清单和包元数据依次写入成功后，构建将完整目录原子发布。失败或取消只清理本次暂存目录，重新构建时用新的输出目录和构建 ID。构建和启动使用相同的生产或开发模式，部署时确保应用的外部依赖从产物目录可解析。

## Controller 示例

### 源码文件

构建器递归扫描 `controllers` 下的 `*.controller.{ts,tsx,js,jsx,mjs,mts}`。每个文件默认导出同步工厂 `(ctx) => definition`，返回一项或多项带有 `method` 和至少一个 `middlewares` 的定义。路由投影沿用 HTTP 的文件规则。页面文件通过 Controller 的静态导入选定，布局通过 `layout` 选定，公开文件按 `publicDir` 的相对路径复制。 [HTTP 文件路由](../http/README.md#按目录装配-controller) · [完整商店源码](../rsc-client/test/fixtures/shop/)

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

`src/pages/ProductDetail.tsx` 默认导出接收对应 props 的服务端组件。可在它内部导入带 `'use client'` 指令的交互组件。

```tsx
export default function ProductDetail({ id }: { id: string }) {
  return <main>商品 {id}</main>
}
```

`src/web/layout.tsx` 默认导出共享布局，浏览器和服务端共用它。

```tsx
import type { ReactNode } from 'react'

export default function Layout({ children }: { children: ReactNode }) {
  return <section>{children}</section>
}
```

构建器在 JSX 转换前识别对 `renderPage` 导入绑定的直接调用，支持导入别名和命名空间成员写法。调用可以放在 Controller 文件中，也可以放在该 Controller 打包依赖图内的本地中间件里，包括构建器能解析的懒加载模块，例如字面量 `import('./shared.js')`。运行时才能确定的导入目标由应用装配。清单为能到达该中间件的各个 Controller 路由登记同一个页面 ID，同一路由与页面的组合只记录一次。

编译器支持静态导入的 JSX 根、属性和展开表达式。页面数据由 Controller 在收到请求后计算。用 props 传递渲染传输支持的数据，Micro 的输入和上下文使用 JSON 值。页面元素放在页面组件内。直接调用中的页面根无法静态解析，或者在属性、展开表达式及子节点中嵌套 JSX 时，构建器会报告文件和源码位置。每次 Controller 编译按解析后的页面文件共享一次源码检查，每个调用仍有自己的诊断位置。编译后的 Controller 工厂只在装配时执行。

页面根也可以通过模块重新导出。渲染器加载发布产物时会校验实际导出值，接受 `memo()` 等可渲染的组件包装，遇到客户端引用、Server Function 引用或非组件值时会报告导出位置并拒绝就绪。

Controller 可以用 `Parameters<typeof ProductDetail>[0]` 等类型从页面组件推断 props。编译器在改写页面调用后移除只用于类型的页面导入，开启 `verbatimModuleSyntax` 时也一样。仍被 Controller 用作运行时值的页面导入会保留。

## 验证

```sh
pnpm --filter @ainess/rsc-site-build... run build
node --test 'packages/rsc-site-build/test/*.test.js'
pnpm --filter @ainess/rsc-client run test:integration
```

构建测试从公开入口验证 Controller 静态识别、浏览器脚本压缩、错误诊断、取消和发布，运行集成测试通过两页商店验证 SSR、水合、Flight 和公开资源。
