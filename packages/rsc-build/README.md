# @ainess/rsc-build

把命名 React 入口构建成可单独部署的 RSC 产物。应用可调用构建函数，也可使用同一个函数提供的 `ainess-rsc` 命令。

## 函数接入

```js
import { buildRscModule } from '@ainess/rsc-build'

const manifest = await buildRscModule({
  root: process.cwd(),
  outputDir: './artifacts/first',
  moduleId: 'catalog',
  buildId: 'first',
  entries: {
    listing: { source: './src/listing.tsx' },
    total: { source: './src/summary.tsx', exportName: 'Summary' },
  },
})
```

`root` 默认当前工作目录。`outputDir` 和入口 `source` 可用绝对路径或相对 `root` 的路径。`moduleId`、`buildId` 和入口名使用 1 到 128 位字母、数字、点、下划线或连字符，以字母或数字开头。省略 `exportName` 时选择默认导出。`signal` 接收 `AbortSignal`，用于取消文件操作并阻止发布。正在运行的编译结束后清理暂存目录。

生成的渲染器把宿主的 `identifierPrefix` 交给 Flight 编码器，服务端组件可直接使用 React `useId()`。组件入口接收 `{ input }`。需要请求数据时，从 `@ainess/rsc/flight/server` 调用 `getRscRenderContext()` 取得服务端作用域内的 `context` 和 `signal`，再把信号传给支持取消的数据读取。React 开发调试数据可能包含作为组件参数传入的值。客户端组件使用 `'use client'`，支持 CSS 和依赖模块。纯服务端模块生成服务端产物。含客户端引用的构建还生成 SSR 和浏览器解析索引。

构建调用返回经校验的 `RscManifest`。输出目录须是新目录，成功后可按构建身份部署。目标的父目录由可信部署方管理。构建失败后清理临时产物。并行发布同一目录时只保留一个完整构建。应用在 [`@ainess/rsc`](https://github.com/cevio/ainess/blob/main/packages/rsc/README.md) 中加载产物。

源码可以使用 ESM，包括声明 `"type": "module"` 的包。CommonJS 依赖使用字符串字面量 `require('react')` 时，浏览器通过宿主的 ESM 映射复用同一份 React，Node 按产物位置加载共享依赖及内置模块。依赖名要能在构建时确定。

客户端组件和打包到组件中的依赖在 SSR 与浏览器使用同一个构建期 `process.env.NODE_ENV`。发布生产构建时设置 `NODE_ENV=production`；省略时使用 `development`，显式传入的其他值也会保留。服务端组件和 Server Functions 按运行进程的环境读取配置。

客户端组件可导入普通 CSS 或 `*.module.css`。CSS Modules 的局部名称按模块、构建和样式文件路径隔离，SSR 与浏览器使用相同名称。普通 CSS 与显式 `:global` 选择器遵循页面的层叠规则。CSS 内相对 `url()` 指向的文件随浏览器产物发布，引用保留查询参数和片段。根相对 URL 由宿主提供，外部 URL、data URL 和文档内片段保持原有含义。样式表的相对 `@import` 和 CSS Modules 的 `composes` 沿用源文件位置解析。

新构建的 `manifest.styles` 按顺序列出页面应加载的浏览器入口样式，未生成样式时为 `[]`。宿主按清单顺序创建样式表链接。CSS 中 `url()` 指向的文件仅作为公开资源提供，即使扩展名为 `.css` 也是如此。

## Server Functions

在单独的源文件顶部声明 `'use server'`，导出普通异步函数。服务端组件导入函数，经组件属性把引用传给客户端组件。水合后客户端可以调用该引用，或把它接到 React 表单和 `useActionState`。构建器为每个函数导出生成 ID，写入 `manifest.functions`，同名函数在不同构建中的调用各自分发。可执行实现随服务端产物部署。

构建器接受可静态识别的本地异步实现及别名、默认导出和 TypeScript 类型导出。客户端源码直接导入函数模块、组件内部的 `'use server'`、函数模块的运行时重导出和把函数模块配置成渲染入口会报错。函数参数来自调用者，在进入 Model 或服务前由应用校验。使用 `getRscRenderContext()` 读取宿主授权后的上下文和取消信号。 [表单示例](https://github.com/cevio/ainess/blob/main/skills/ainess/references/rsc-build.md#从组件传递-server-functions) · [宿主接入](https://github.com/cevio/ainess/blob/main/packages/rsc/README.md#server-functions)

## CLI

将函数示例中的配置对象作为 ESM 文件的默认导出，然后运行。

```sh
ainess-rsc build ./rsc.config.mjs
ainess-rsc verify ./artifacts/first
```

CLI 以调用目录解析配置文件或校验目录。配置中的 `root` 以配置文件目录为基准，省略时使用配置文件目录。命令成功时在标准输出打印清单 JSON，错误使用标准错误和非零退出码。构建及校验会响应 `SIGINT` 和 `SIGTERM`，构建会清理本次拥有的暂存目录。

## 验证

构建工作区后运行 `node --test 'packages/rsc-build/test/*.test.js'`。运行 `node --test packages/rsc-build/test/browser.integration.js` 验证真实浏览器接入。可以用 `AINESS_TEST_CHROMIUM_EXECUTABLE` 提供 Chromium 或 Chrome 的可执行文件路径。用 `NODE_ENV=production` 运行相同测试可以覆盖生产 Flight 编解码。
