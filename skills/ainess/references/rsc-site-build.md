# @ainess/rsc-site-build

在 HTTP Controller 用 `renderPage(request, <Page />)` 定义网站页面时，选择本包将 Controller、布局、RSC 页面和公开资产构建成一个可部署目录。应用把本包安装为开发依赖，通过 `@ainess/rsc-client` 运行产物。 [构建手册](https://github.com/cevio/ainess/blob/main/packages/rsc-site-build/README.md) · [网站启动](rsc-client.md)

```sh
pnpm add -D @ainess/rsc-site-build
```

在项目目录运行以下构建脚本。生产构建与启动均使用 `NODE_ENV=production`，应用提供兼容的 React 和 Flight 运行时。生产构建会精简水合入口、布局、共享运行时和页面分片的 `.js` 文件内容并缩短局部标识符，保留公开导出和许可声明。`publicDir` 文件原样复制。完整目录包含构建脚本、Controller、页面、布局和应用配置，可以一起复制。 [两页 Controller 站点](../samples/rsc-site/README.md)

```js
import { buildWeb } from '@ainess/rsc-site-build'

const manifest = await buildWeb({
  root: process.cwd(),
  layout: 'src/web/layout.tsx',
  outputDir: './release',
  moduleId: 'shop',
  buildId: 'release-001',
})
console.log(manifest.pages)
```

本包也从主入口导出 `BuildWebOptions` 和 `WebManifest`。旧构建脚本需要把函数和选项类型的导入改到上述路径。各 Controller 中的 `renderPage` 继续从 `@ainess/rsc-client` 导入。

`root` 默认是当前目录，`controllers` 默认为 `src/controllers`，`publicDir` 默认为 `public`，`layout` 需要默认导出接收 `children` 的客户端兼容组件。在 Controller 或它打包的本地中间件中直接使用导入绑定调用 `renderPage(request, <Page />)`。支持字面量 `import()` 等可解析依赖，清单为共享中间件的各个可达路由登记同一个页面 ID。运行时才能确定的导入目标由应用装配。同一次 Controller 编译共享解析到同一页面文件的源码检查，并按各调用的位置报告错误。

Controller 可以用 `Parameters<typeof Page>[0]` 从页面组件推断 props。改写页面调用后，只用于类型的页面导入会移除，仍被用作运行时值的导入会保留。

Controller 和服务端布局可导入本地 CommonJS 辅助模块。辅助模块用字符串字面量 `require()` 引用外置模块时，Node 从部署产物的位置按 `require` 条件加载。

站点生成的浏览器导入映射包含 `react/compiler-runtime`，React Compiler 生成的客户端组件与布局共用同一份 React 实例。共享入口通过 `'module.exports'` 让 CommonJS 依赖取得对应的默认导出。同一份共享名单也用于 RSC 浏览器编译，其他浏览器依赖按浏览器条件解析并随客户端组件打包。

输出目录必须是新路径，父目录应已存在。使用 Controller 发布链接时，根路径解析沿用 Loader 的规则。清单和包元数据写入成功后，构建原子发布完整目录。构建失败或调用者通过 `signal` 取消时会清理本次暂存目录。仅由取消导致的失败交还原始取消原因。独立编译诊断和公开资产复制错误按原失败报告。浏览器样式和资源随站点发布。需要从 Node 动态读取旧版私有 SSR CSS 产物时传 `retainSsrCssAssets: true`。 [Loader](loader.md) · [独立 RSC 构建](rsc-build.md)
