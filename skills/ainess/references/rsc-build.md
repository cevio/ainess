# @ainess/rsc-build

开发或部署流程需要产出独立的 RSC 构建时，调用 `buildRscModule(options)`。运行方使用 `@ainess/rsc` 加载同一构建。本版使用 React、React DOM 和 `react-server-dom-webpack` `19.3.1`，需要 Node.js 22.13 及以上的 22.x 或 Node.js 24.11 及以上。 [构建手册](https://github.com/cevio/ainess/blob/main/packages/rsc-build/README.md) · [运行接入](rsc.md)

## 构建一个命名入口

构建生产版本时使用 `NODE_ENV=production`。客户端组件及其打包依赖在 SSR 与浏览器两份产物中共用构建时的 `NODE_ENV`，未设置时默认为 `development`。服务端组件和 Server Functions 可以读取运行进程的环境。

浏览器索引和所有生成的浏览器脚本使用 `.js` ESM。宿主按清单的 `targets.browser` 和公开文件路径加载，保留已有构建的原始 URL。服务端和私有 SSR 目标仍使用 `.mjs`。新产物应分配新的 `buildId`。私有的 `browser/package.json` 让 Node 在 CommonJS 项目中也能导入浏览器 ESM。若用 Node 直接检查这些入口，需要提供实际安装的外置依赖。

设置 `NODE_ENV=production` 后，函数和 CLI 自动压缩浏览器索引、页面入口、共享分片、动态入口的 JS 和生成的 CSS，缩短 JS 局部标识符并保留公开导出名，按服务端入口和显式动态导入追踪引用。构建器在内存中比较合包前后的每页静态请求、脚本体积和跨页缓存复用，可能增加构建时间和内存占用。保持组件独立即可，无需手动合成一个入口。索引包含全构建引用，同一物理文件的引用共用一次导入，成功后复用结果，失败后索引允许下次调用重新导入。

同页条件渲染的组件可能一起下载，初始化仍按引用需要执行。按页合包时，已外置的 `react`、`react/jsx-runtime` 和 `react-dom` 可以按需加载。`import * as DOM from 'react-dom'` 保留与 `await import('react-dom')` 相同的命名空间对象。宿主映射须提供所需的具名导出，缺少导出会使依赖它的引用加载失败。合包不改变 `browserSharedModules`，共享 `react-dom/client` 等子路径仍须按原规则配置。

要延迟下载某项功能，使用 `import()`。同一组件也作为 Flight 引用时，会保留可直接导入的入口。默认导入（含混合默认导入）、通配重导出、顶层 `await`、共享服务端文件中无法区分的导出和需要维持初始化顺序的模块可能限制合并。实际请求数取决于依赖图，HTTP 压缩由部署层配置。 [跨构建复用](rsc-host.md#跨构建共享浏览器模块)

示例应用提供 `@ainess/rsc-build`、`@ainess/rsc`、`react`、`react-dom` 和 `react-server-dom-webpack`。在应用目录创建 `listing.jsx`。

```jsx
import Counter from './counter.jsx'

export default function Listing({ input }) {
  return <main><h1>{input.title}</h1><Counter /></main>
}
```

将客户端组件保存为 `counter.jsx`。

```jsx
'use client'

import { useState } from 'react'

export default function Counter() {
  const [count, setCount] = useState(0)
  return <button onClick={() => setCount(count + 1)}>{count}</button>
}
```

将应用的构建入口保存为 `build.mjs`，运行 `NODE_ENV=production node build.mjs`。

```js
import { fileURLToPath } from 'node:url'
import { buildRscModule } from '@ainess/rsc-build'

const buildId = process.argv[2] ?? 'first'
const manifest = await buildRscModule({
  root: fileURLToPath(new URL('./', import.meta.url)),
  outputDir: `./artifacts/${buildId}`,
  moduleId: 'catalog',
  buildId,
  entries: { listing: { source: './listing.jsx' } },
})
console.log(manifest.entries)
```

构建输出 `['listing']`，在 `artifacts/first` 生成服务端、SSR 和浏览器产物及清单。纯服务端构建可以省略客户端组件。应用可以声明多个命名入口，用 `exportName` 选择命名导出。重新构建时选择新的 `buildId` 和输出目录。将构建交给 [HTTP 与 Worker 示例](rsc.md#用-http-和-worker-提供-flight) 可验证实际渲染。

客户端组件可导入普通 CSS 或 `*.module.css`。同名局部类在不同构建里各自生效，普通选择器和 `:global` 遵循页面的层叠顺序。样式表中的相对 `url()` 资源随构建发布，查询参数和片段保留。使用 `url('/assets/banner.svg')` 一类根相对路径时，由应用在对应地址提供文件。

SSR 和浏览器继续使用同一 CSS Modules 局部名称。SSR 默认保留 JavaScript 可达的文件，浏览器仍提供入口样式和 CSS 关联资源。如果 Node 代码需要动态读取旧构建的私有 `ssr/` 样式文件或关联资源，构建时设置 `retainSsrCssAssets: true`。

自行装配页面时，按 `manifest.styles` 顺序加载新构建的入口样式。没有入口样式的构建返回空数组。用清单的公开文件提供资源请求，包括样式内引用的字体和图像。

函数调用中，`root` 默认当前工作目录，`source`、`outputDir` 支持绝对路径或相对 `root` 的路径。`moduleId`、`buildId`、入口名必须以 ASCII 字母或数字开头，可继续使用字母、数字、点、下划线和连字符，长度最多 128。输入作为组件参数传入。仅服务器使用的请求上下文和取消信号从 `getRscRenderContext()` 读取。 [请求作用域](rsc.md)

可选的 `browserSharedModules` 精确指定由宿主 import map 提供的浏览器模块标识，包括需要共享的子路径。其余依赖随客户端组件打包。在精确模式下，CommonJS `require()` 得到共享 ESM 的模块命名空间。宿主可导出 `'module.exports'` 以选择直接返回的值。独立构建省略该选项时，默认外置 `react`、`react-dom`、`react-server-dom-webpack` 及各自子路径。

构建在目标旁的暂存目录写入产物，校验清单后原子发布。输出目录由应用或部署方管理，目标必须是新目录。失败或取消清理本次暂存产物。`signal` 取消文件操作并阻止发布，已启动的编译在结束后完成清理。SSR 与浏览器目标只因该信号停止时，构建交还同一个原始取消原因。独立的编译或文件操作错误仍会报告。并行发布同一路径只有一个构建成功。

自定义构建器可从 `@ainess/rsc-build/publish` 导入 `publishDirectory(output, prepare, options)` 用同一原子发布机制。调用方在 `prepare(staging)` 中生成完整非空产物，提供暂存前缀、冲突与清理错误工厂，并可指定父目录准备函数和取消信号。预检发现已有目标时调用 `outputExists(output)`。并发提交在预检后遇到冲突时，保留原生 `rename` 错误。 [发布入口契约](https://github.com/cevio/ainess/blob/main/packages/rsc-build/README.md#为构建器发布目录)

组合 esbuild 构建时可从 `@ainess/rsc-build/esbuild` 导入 `buildWithSignal(options, signal?)`，把同一信号传给插件的文件操作。全部诊断均来自这次取消时拒绝并交还原始取消原因，独立诊断和取消同时发生时保留 esbuild 的完整错误。 [取消契约](https://github.com/cevio/ainess/blob/main/packages/rsc-build/README.md#在-esbuild-中传递取消)

组合构建器可使用 `@ainess/rsc-build/node-esm` 导出的 `nodeExternalRequires()`。该 esbuild 插件把 Node ESM 目标中 CommonJS 静态 `require()` 的外置依赖交给 Node，按产物所在位置和原生 `require` 条件解析。独立 RSC 构建与网站构建已接入。 [组合构建示例](https://github.com/cevio/ainess/blob/main/packages/rsc-build/README.md#为构建器保留-node-的-commonjs-加载)

## 从组件传递 Server Functions

在 `actions.js` 声明模块级 `'use server'`。下面的动作返回表单结果。写入业务数据时，HTTP 宿主在读取参数前通过 `authorize` 认证用户、校验来源或 CSRF 凭据并判断目标访问权限。应用在调用 Model 或服务前校验外部字段，Model 或业务服务按领域规则核验具体写入权限。

```js
'use server'

export async function readTitle(_previous, form) {
  const title = form.get('title')
  if (typeof title !== 'string' || title.trim() === '') throw new TypeError('Title is required')
  return title.trim()
}
```

将上例的 `listing.jsx` 和 `counter.jsx` 换成下列两个组件，然后运行 `NODE_ENV=production node build.mjs second`。带表单的版本生成在 `artifacts/second`，它和第一次生成的 `artifacts/first` 可以同时部署。

```jsx
import TitleForm from './counter.jsx'
import { readTitle } from './actions.js'

export default function Listing({ input }) {
  return <main><h1>{input.title}</h1><TitleForm submit={readTitle} /></main>
}
```

```jsx
'use client'

import { useActionState } from 'react'

export default function TitleForm({ submit }) {
  const [title, action] = useActionState(submit, '')
  return <form action={action}>
    <input name="title" aria-label="Title" />
    <button type="submit">Preview</button>
    <output>{title}</output>
  </form>
}
```

构建后的 `manifest.functions` 包含公开函数 ID。服务端组件把构建限定的引用交给客户端，函数实现随服务端产物部署。客户端直接导入 `'use server'`、内联指令和运行时重导出会报构建错误。宿主还需 [装配函数调用和浏览器解码](rsc.md#用-http-接入-server-functions) 才能提交表单。

## CLI 与验证

将构建选项作为 ESM 配置的默认导出后，可以运行 `ainess-rsc build ./rsc.config.mjs`。CLI 内的 `root` 以配置文件目录为基准，省略时使用配置文件目录。运行 `ainess-rsc verify ./artifacts/first` 检查实际文件。两个命令成功时在标准输出打印清单 JSON，构建和校验接收进程取消信号。

在 Ainess 源码工作区构建后，运行 `node --test 'packages/rsc-build/test/*.test.js'` 验证构建和 CLI。`pnpm --filter @ainess/rsc-build test:integration` 使用本机 Chrome 或 Playwright Chromium 验证 SSR、水合和各页实际请求，可以用 `AINESS_TEST_CHROMIUM_EXECUTABLE` 指定浏览器路径。设置 `NODE_ENV=production` 验证生产 Flight 编解码。运行 `NODE_ENV=production AINESS_RSC_BUILD_BENCHMARK=1 node --test packages/rsc-build/test/production.integration.js`，记录冷加载 JS 请求数、原始字节和五轮固定延迟下首次点击更新计数的中位耗时。
