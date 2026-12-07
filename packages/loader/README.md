# @ainess/loader

为按目录装配的功能提供模块扫描、默认导出解码和文件路由解析。它使用 Node.js 原生目录、文件及 ESM API。需要装配 HTTP Controller、Model 或 RPC 方法时，优先使用对应包的目录入口，并按其契约注册和清理。 [HTTP Controller](../http/README.md#按目录装配-controller) · [Model 目录](../model/README.md#按目录装配) · [Micro Controller](../micro/README.md#按目录装配-rpc-方法)

主入口接收调用方传入的选项与解码函数。目录内容是本地可导入模块，配置中心的订阅和 YAML 解析由装配层处理。

## 快速开始

宿主使用 `@ainess/loader`。创建 `tasks/health.task.mjs`，以默认导出提供一个任务定义。

```js
export default 'health'
```

同目录也可放置 `tasks/readiness.task.js`。以下例子使用 ESM，`.js` 所在包需要声明 `"type": "module"`，例如在 `tasks/package.json` 写入 `{"type":"module"}`。

```js
export default 'readiness'
```

把下面的内容保存为同级的 `scan.mjs`，运行 `node scan.mjs`。指定目录相对于此模块，从其他工作目录执行也能找到它。

```js
import { loadModules } from '@ainess/loader'

const tasks = await loadModules({
  directory: new URL('./tasks/', import.meta.url),
  suffix: 'task',
}, (value) => {
  if (typeof value !== 'string') throw new TypeError('Expected a task name')
  return value
})

for (const { file, value } of tasks) {
  console.log(file.relativePath, file.stem, value)
}
```

按路径顺序输出 `health.task.mjs health health` 和 `readiness.task.js readiness readiness`。业务包在解码函数中验证自己的定义，然后使用已验证的 `value`。

如果宿主还需装配 `tasks/legacy.task.cjs`，在调用时传入 `extensions: ['.js', '.mjs', '.cjs']`。Node.js 原生导入会把该文件的 `module.exports` 作为默认导出。

```js
module.exports = 'legacy'
```

自定义扩展名只改变文件匹配范围。TypeScript 等格式仍需由宿主支持原生导入，或在扫描前编译为允许运行的模块。

## 扫描与导入

| 从 `@ainess/loader` 导入 | 用法 |
| --- | --- |
| `resolveModuleDirectory(directory)` | 异步解析模块根的路径字符串，返回其真实路径。自定义目录装配可直接复用。 |
| `scanModules(options)` | 扫描并返回 `Promise<readonly ModuleFile[]>`。可先检查路径、排序后的清单或筛选需要导入的文件。 |
| `resolveModuleFiles(options, relativePaths)` | 只检查清单列出的路径，按清单顺序返回符合相同后缀及普通文件规则的 `ModuleFile[]`。 |
| `prepareModuleExtensions(value)` | 校验扩展名列表，返回冻结的 `readonly string[]`。复用该结果执行多次扫描或清单解析。 |
| `prepareModulePaths(value, { unique? })` | 校验清单列表，返回冻结的 `readonly string[]`。`unique: true` 时按首次出现顺序去重。 |
| `importModules(files, decode, signal?, options?)` | 按输入顺序导入并解码。`decode(value: unknown, file: ModuleFile)` 可同步或异步返回 `T`。返回 `Promise<readonly { file: ModuleFile; value: T }[]>`。 |
| `loadModules(options, decode)` | 组合全量扫描与导入，返回与 `importModules()` 相同的结果。全部候选都需要加载时直接调用。 |

`LoadModulesOptions` 的 `directory` 是工作目录相对路径、绝对路径或 `file:` URL，调用时必填。`suffix` 是不含路径分隔符的非空字面文件名后缀，如 `task`，匹配 `.<suffix><extension>`。`extensions` 接受字符串数组，默认 `['.js', '.mjs']`。传入自定义数组会替换默认值，格式错误时抛出 `TypeError`。全量扫描递归收集普通文件，大小写敏感，包含隐藏目录并跳过目录内的符号链接。全量扫描遇到目录不存在、根路径是文件或目录读取失败时拒绝。

`ModuleFile` 提供 `absolutePath`、用 `/` 分段的 `relativePath`，以及去掉后缀和扩展名的 `stem`。例如 `tasks/health.task.mjs` 在上例中的 `relativePath` 是 `health.task.mjs`，`stem` 是 `health`。扫描按相对路径排序。

扫描根目录可以经由符号链接访问。记录的 `absolutePath` 保留传入的目录路径，原始记录在 `importModules()` 中使用扫描时解析到的真实目录。筛选后直接传入记录即可保留这一行为，切换链接后重新扫描会使用新目录。

`scanModules()` 和 `resolveModuleFiles()` 都通过 `resolveModuleDirectory()` 解析模块根。macOS 原子切换发布目录链接时，`realpath` 可能连续报告 `EINVAL`。根路径遇到该错误时最多重试两次。重试收到 `ENOENT` 时保留初次 `EINVAL`。其余错误或重试耗尽时的错误原样传播。此策略限于根路径，清单中的文件仍按其原有规则检查。

手头已有构建清单时，可以用 `resolveModuleFiles({ directory, suffix: 'task' }, ['health.task.mjs'])`。它使用 `/` 分隔的相对路径，跳过缺失、不匹配及经过内部符号链接的条目，根目录缺失时返回空清单，其他 I/O 错误正常传播。调用方可对照返回的 `relativePath` 报告必须存在却缺失的产物。未去重的重复条目按清单保留，业务名称冲突由使用方校验。原始记录保留这次解析得到的真实根目录。

从配置或构建清单读取待复用的列表时，先调用相应的 `prepareModule…()`。参数接受 `unknown`，必须是每项均为字符串的密集数组，否则抛出 `TypeError`。省略 `unique` 时保留清单顺序和重复项。把冻结快照原样交给同一 Loader 实例，可复用校验结果。路径规则及文件状态在每次解析清单时检查。

`scanModules()` 只读目录。需要在执行模块前校验整批路径时，先扫描，校验后再用 `importModules()` 处理选定的文件。导入会执行模块顶层代码，并遵循 Node 的 ESM 缓存语义。把注册、连接和其他可清理的资源交给消费方，便于在导入或解码失败后回收。缺少默认导出、导入失败或解码失败时，错误带文件相对路径和 `cause`。

可选的 `AbortSignal` 由调用方控制。中止时 `importModules()` 默认等待正在执行的导入或解码结束，再用信号原因拒绝任务并跳过后续步骤。热切换入口可传入第四个参数 `{ stopWaitingOnAbort: true }`，以信号原因立即结束等待，并观察已经开始的任务。在这一模式下，先结束等待的独立导入或解码错误会带文件路径与原因传播。资源和注册应由调用方的生命周期管理。

## 文件路由

`createFileRouteParser(prefix?, source?)` 校验前缀一次，返回 `(stem: string, source?: string) => readonly FileRouteSegment[]`。`prefix` 默认为空，可用 `/api` 或 `/api/` 前置路径。两个 `source` 分别定位前缀配置和文件。每次调用继续检查文件段与前缀间的参数重名以及通配位置。

```js
import { createFileRouteParser } from '@ainess/loader'

const parse = createFileRouteParser('/api', 'Controller 路由前缀')
const route = parse('users/[id]', 'users/[id].controller.mjs')
console.log(route)
```

| 写法 | 结果 |
| --- | --- |
| `users/index` | `users` 静态段。文件名 `index` 表示所在目录。 |
| `users/(staff)/[id]` | `users` 静态段及 `id` 参数。`(staff)` 组织源码目录。 |
| `files/[...parts]` | `files` 静态段及末尾 `parts` 通配段。 |

`FileRouteSegment` 按 `kind` 区分 `{ kind: 'static', value }`、`{ kind: 'parameter', name }` 和 `{ kind: 'catch-all', name }`。消费方将段转换成目标路由器支持的语法。空段、非法静态段、无效或重复的参数名、出现在中间的通配段会抛出 `TypeError`。单独的 `index` 对应零段，消费方可将它映射成根路径。

## 验证

在仓库根目录先运行 `pnpm build`，再运行 `node --test packages/loader/test/loader.test.js`。根 `pnpm test` 也包含此用例。测试用临时目录验证真实扫描、选择性导入、路径语法和失败原因。 [扫描与路由测试](test/loader.test.js)
