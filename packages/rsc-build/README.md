# @ainess/rsc-build

把命名 React 入口构建成可单独部署的 RSC 产物。应用可调用构建函数，也可使用同一个函数提供的 `ainess-rsc` 命令。

构建输入来自下方的函数参数或 CLI 读取的 ESM 配置。运行期接入配置中心时，由应用在部署后选择已发布的构建。用 HTTP Controller 文件自动生成页面入口时，从站点构建包调用 `buildWeb()`。 [运行接口](../rsc/README.md#配置) · [Controller TSX 站点](../rsc-site-build/README.md)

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

`root` 默认当前工作目录。`outputDir` 和入口 `source` 可用绝对路径或相对 `root` 的路径。`moduleId`、`buildId` 和入口名使用 1 到 128 位字母、数字、点、下划线或连字符，以字母或数字开头。省略 `exportName` 时选择默认导出。`signal` 接收 `AbortSignal`，用于取消文件操作并阻止发布。正在运行的编译结束后清理暂存目录。各目标只因该信号停止时以 `signal.reason` 拒绝，独立的编译和文件错误仍会报告。

生成的渲染器把宿主的 `identifierPrefix` 交给 Flight 编码器，服务端组件可直接使用 React `useId()`。组件入口接收 `{ input }`。需要请求数据时，从 `@ainess/rsc/flight/server` 调用 `getRscRenderContext()` 取得服务端作用域内的 `context` 和 `signal`，再把信号传给支持取消的数据读取。React 开发调试数据可能包含作为组件参数传入的值。客户端组件使用 `'use client'`，支持 CSS 和依赖模块。纯服务端模块生成服务端产物。含客户端引用的构建还生成 SSR 和浏览器解析索引。

主入口导出 `buildRscModule(options: BuildRscModuleOptions): Promise<RscManifest>` 和入口类型 `RscModuleEntry`。输出目录须是新目录，成功后可按构建身份部署。目标的父目录由可信部署方管理。构建失败后清理临时产物。并行发布同一目录时只保留一个完整构建。应用在 [`@ainess/rsc`](../rsc/README.md#应用内加载) 中加载产物。

源码可以使用 ESM，包括声明 `"type": "module"` 的包。CommonJS 依赖使用字符串字面量 `require('react')` 时，浏览器通过宿主的 ESM 映射复用同一份 React，Node 按产物位置加载共享依赖及内置模块。依赖名要能在构建时确定。

`browserSharedModules` 是宿主可选的浏览器共享模块列表。省略时外置 `react`、`react-dom`、`react-server-dom-webpack` 及各自的子路径。提供列表时，浏览器导入和 CommonJS 字面量 `require()` 都按模块标识精确匹配，宿主的 import map 提供所列模块。需要共享子路径时将它单独列入名单。其余依赖按浏览器条件解析并打包，空列表表示由构建器解析全部浏览器依赖。该选项只用于浏览器产物。

启用精确名单后，客户端的 `require()` 返回共享 ESM 的模块命名空间，保留默认导出和命名导出。宿主可用字符串导出名 `'module.exports'` 指定 CommonJS 得到的值，包括 `false` 或 `undefined`。 [Node.js 的 ESM 互操作](https://nodejs.org/api/modules.html#loading-ecmascript-modules-using-require)

客户端组件和打包到组件中的依赖在 SSR 与浏览器使用同一个构建期 `process.env.NODE_ENV`。发布生产构建时设置 `NODE_ENV=production`；省略时使用 `development`，显式传入的其他值也会保留。服务端组件和 Server Functions 按运行进程的环境读取配置。

客户端组件可导入普通 CSS 或 `*.module.css`。CSS Modules 的局部名称按模块、构建和样式文件路径隔离，SSR 与浏览器使用相同名称。普通 CSS 与显式 `:global` 选择器遵循页面的层叠规则。CSS 内相对 `url()` 指向的文件随浏览器产物发布，引用保留查询参数和片段。根相对 URL 由宿主提供，外部 URL、data URL 和文档内片段保持原有含义。样式表的相对 `@import` 和 CSS Modules 的 `composes` 沿用源文件位置解析。

新构建的 `manifest.styles` 按顺序列出页面应加载的浏览器入口样式，未生成样式时为 `[]`。宿主按清单顺序创建样式表链接。CSS 中 `url()` 指向的文件仅作为公开资源提供，即使扩展名为 `.css` 也是如此。

SSR 继续编译 CSS Modules 以保留相同的局部名称，默认发布 SSR JavaScript 可达的文件，浏览器仍发布样式和 CSS 引用的公开资源。若现有 Node 代码用动态路径读取旧构建的私有 `ssr/` 样式副本或 CSS 资源，设置 `retainSsrCssAssets: true` 沿用旧布局。

## 生产浏览器产物

在运行 `buildRscModule()` 的进程中设置 `NODE_ENV=production`，或运行 `NODE_ENV=production ainess-rsc build ./rsc.config.mjs`。两种入口都自动压缩浏览器索引、组件、共享代码、动态导入的 JS 和构建生成的 CSS，保留许可声明与 CSS Modules 局部名称。其他环境保留可读产物和逐引用入口。更改运行期环境不会改写已发布的构建。

构建器按服务端入口的静态依赖关系合并可以一起初始化的客户端组件。一个文件可以提供多个 Flight 引用，每个引用仍有独立的导出集合，同名导出和实时绑定保持有效。索引包含整个构建的引用信息，页面首次访问时按引用加载实现。新增其他页面可能增大索引。

同组引用共用一次动态导入。加载成功后，后续引用复用结果。加载失败时，正在等待的调用收到同一个错误，索引释放失败的 Promise，后续调用可以再次发起导入。浏览器自身的模块缓存仍然生效。

- 同一个入口下，条件渲染的组件可能一起下载。需要明确延后下载的功能使用 `import()`。带初始化副作用的模块、不同的外置依赖和动态导入边界会限制合并。
- 多个入口通过同一服务端文件或重导出间接引用组件时，构建器保守地保留独立入口。构建内的共享依赖仍复用同一实例。实际文件数取决于依赖图。
- 生产构建在内存中再次打包浏览器 JS，增加构建期工作和内存占用。宿主仍通过 `manifest.targets.browser` 加载索引、按 `manifest.styles` 加载样式，并按清单公开资源。不要根据引用 ID 拼接文件名。清单记录最终文件的字节数和 SHA-256。HTTP 压缩与缓存策略由资源服务或部署层设置。

## 源码文件

通过 `entries` 明确选择源码文件和导出名，依赖图按导入解析。下列三个源文件对应上面的构建配置。

`src/listing.tsx` 接收构建入口的 `input`，将可序列化的组件属性传给客户端。

```tsx
import Counter from './counter.js'

export default function Listing({ input }: { input: { initial?: number } }) {
  return <Counter initial={input.initial ?? 0} />
}
```

`src/counter.tsx` 在模块首部声明 `'use client'`。构建器为用到的导出生成浏览器与 SSR 索引。

```tsx
'use client'

import { useState } from 'react'

export default function Counter({ initial }: { initial: number }) {
  const [count, setCount] = useState(initial)
  return <button onClick={() => setCount(count + 1)}>{count}</button>
}
```

`src/summary.tsx` 为第二个入口 `total` 提供名为 `Summary` 的服务端组件。

```tsx
export function Summary({ input }: { input: { total: number } }) {
  return <p>{input.total}</p>
}
```

## Server Functions

在单独的源文件顶部声明 `'use server'`，导出普通异步函数。服务端组件导入函数，经组件属性把引用传给客户端组件。水合后客户端可以调用该引用，或把它接到 React 表单和 `useActionState`。构建器为每个函数导出生成 ID，写入 `manifest.functions`，同名函数在不同构建中的调用各自分发。可执行实现随服务端产物部署。

构建器接受可静态识别的本地异步实现及别名、默认导出和 TypeScript 类型导出。客户端源码直接导入函数模块、组件内部的 `'use server'`、函数模块的运行时重导出和把函数模块配置成渲染入口会报错。函数参数来自调用者，在进入 Model 或服务前由应用校验。使用 `getRscRenderContext()` 读取宿主授权后的上下文和取消信号。 [函数、服务端页面和客户端表单的完整文件示例](../../skills/ainess/references/rsc-build.md#从组件传递-server-functions) · [宿主接入](../rsc/README.md#server-functions)

## CLI

将函数示例中的配置对象作为 ESM 文件的默认导出，然后运行。

```sh
ainess-rsc build ./rsc.config.mjs
ainess-rsc verify ./artifacts/first
ainess-rsc --help
```

CLI 以调用目录解析配置文件或校验目录。配置中的 `root` 以配置文件目录为基准，省略时使用配置文件目录。`build` 返回构建清单，`verify` 校验已发布目录并返回其中的清单。命令成功时在标准输出打印清单 JSON，错误使用标准错误和非零退出码。`--help` 或 `-h` 输出用法。构建及校验会响应 `SIGINT` 和 `SIGTERM`，构建会清理本次拥有的暂存目录。

构建暂存目录复用 RSC 验件器的普通文件遍历和 SHA-256 摘要。发布时写入完整清单，并将暂存目录原子发布到新路径。

## 为构建器发布目录

`@ainess/rsc-build/publish` 提供 `publishDirectory(output, prepare, options)`，供拥有自己文件布局和清单的构建器复用。传入绝对目标路径及 `async prepare(staging)`，在本次独有的暂存目录内完成全部文件写入，留下非空的可发布目录。发布成功后返回 `prepare` 的结果。

`options` 的类型是 `DirectoryPublicationOptions`。`stagingPrefix` 指定本次暂存目录的名称前缀。目标父目录由调用方准备，也可传入 `prepareParent(parent)` 创建，函数会等待该回调完成。可选 `signal` 在建目录和原子切换前检查取消。由该信号触发的取消以 `signal.reason` 拒绝。构建或文件操作抛出的独立错误照常传播。预检发现目标已存在时，由 `outputExists(output)` 创建错误。多个发布都通过预检后，先完成的发布会留下完整目录，提交失败的调用收到原生 `rename` 错误，例如 `ENOTEMPTY`。失败时只删除本次暂存目录。清理也失败时，由 `cleanupFailed(failure, cleanupError)` 创建包含两次失败的错误。独立 RSC 构建和网站构建通过该入口发布各自的清单。

## 在 esbuild 中传递取消

`@ainess/rsc-build/esbuild` 提供 `buildWithSignal(options, signal?)`。它接受同一份 esbuild 构建选项并返回构建结果。信号在构建前后均可阻止继续执行。插件可用同一个信号取消文件读取等工作。正在运行的编译仍等待结束。全部失败诊断都源于该信号时，函数以 `signal.reason` 拒绝。只要有独立的编译诊断，就传播带全部诊断的原始 esbuild 错误。产物的暂存、发布和清理由调用方管理。

## 为构建器保留 Node 的 CommonJS 加载

`@ainess/rsc-build/node-esm` 导出的 `nodeExternalRequires()` 返回 esbuild 插件。用于 `platform: 'node'`、`format: 'esm'` 的打包目标，把 CommonJS 中静态引用的外置模块交给产物所在位置的 `createRequire()`。外置范围由当前 esbuild 目标决定，包括 Node 内置模块和配置为外置的依赖。部署时保留这些依赖，Node 会按原生 `require` 条件解析。`buildRscModule()` 和 `buildWeb()` 已为各自的 Node 目标接入该插件。

```js
import { nodeExternalRequires } from '@ainess/rsc-build/node-esm'
import { build } from 'esbuild'

await build({
  entryPoints: ['src/main.js'],
  outfile: 'dist/main.mjs',
  platform: 'node',
  format: 'esm',
  bundle: true,
  packages: 'external',
  plugins: [nodeExternalRequires()],
})
```

## 验证

在工作区根目录执行以下命令。集成测试使用本机 Chrome 或 Playwright Chromium，可用 `AINESS_TEST_CHROMIUM_EXECUTABLE` 指定可执行文件路径。

```sh
pnpm build
node --test 'packages/rsc-build/test/*.test.js'
pnpm --filter @ainess/rsc-build test:integration
NODE_ENV=production pnpm --filter @ainess/rsc-build test:integration
NODE_ENV=production pnpm --filter @ainess/rsc-host test:integration
```

`production.integration.js` 通过真实 Worker、Flight 和浏览器验证 5 个组件、50 个组件、两页各 5 和 45 个组件的冷加载，以及共享状态和按需交互。统计当前构建 `browser/` 下实际请求的 `.mjs`，包括索引、共享文件和预加载。字节数取响应正文原始大小，排除请求头、响应头、宿主运行时、Flight 和 CSS。

用下列命令对比同一环境下的构建器版本。交互样例在 50 个小组件之外增加一个计数按钮，使用五个新浏览器上下文，设置 150 ms 网络延迟且不限制带宽。测试输出请求数、总字节、索引字节、构建内最长请求发起链的层数，以及从导航开始到首次点击更新计数的耗时和中位数。耗时只用于对照，不作为测试阈值。

```sh
NODE_ENV=production AINESS_RSC_BUILD_BENCHMARK=1 node --test packages/rsc-build/test/production.integration.js
```
