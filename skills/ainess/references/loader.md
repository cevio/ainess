# @ainess/loader

需要新模块或文件路由时，用 `scanModules({ directory, suffix, extensions })` 取有序文件清单，用 `createFileRouteParser(prefix?, source?)` 一次准备前缀，再逐项解析路径。用 `importModules(files, decode, signal?)` 导入和校验选中的默认导出。只需要全部扫描和导入时使用 `loadModules()`。先校验可从文件路径判断的错误，再执行模块。消费方负责业务注册、取消及资源清理。 [loader 手册](https://github.com/cevio/ainess/blob/main/packages/loader/README.md)

## 复用 Loader

开发其他目录插件时，复用扫描和导入。应用需要 `@ainess/loader`。先在 `views/(public)/index.view.mjs` 保存以下定义。

```js
export default 'home'
```

在项目根目录保存 `load-views.mjs`。运行 `node load-views.mjs`，解析结果包含静态段 `preview`，消费包可用它注册 `/preview`。`(public)` 分组段在解析时省略，模块的默认导出为 `home`。

```js
import { createFileRouteParser, importModules, scanModules } from '@ainess/loader'

const files = await scanModules({ directory: new URL('./views/', import.meta.url), suffix: 'view' })
const parse = createFileRouteParser('/preview', '视图前缀')
const routes = files.map(({ stem, relativePath }) => parse(stem, relativePath))
const views = await importModules(files, (value) => {
  if (typeof value !== 'string') throw new TypeError('Expected a view name')
  return value
})

console.log(routes, views.map(({ value }) => value))
```

`scanModules()` 默认匹配 `.js` 和 `.mjs`，可按需传入 `extensions`。它先给出按相对路径排序的记录，便于导入前统一发现路径错误。`importModules()` 依次执行模块并把默认导出交给解码器。信号中止后默认等当前步骤结束，再以信号原因拒绝。需要热切换的调用方可传第四个参数 `{ stopWaitingOnAbort: true }`，信号会立即结束等待，已开始的原生导入或解码仍会完成。先结束等待的独立失败会带文件路径传播。消费插件管理业务注册、冲突回滚和卸载。无需预处理时可直接用 `loadModules(options, decode)`。 [HTTP Controller](http.md) · [Model 目录](model.md#按目录装配并调用) · [Micro Controller](micro.md#通过-micro-调用已登记服务)

通过符号链接扫描时，将筛选后的原始文件记录交给 `importModules()`，以使用扫描时的真实目录。链接切换后重新扫描可加载新目录。

需要单独确定模块根时，用 `resolveModuleDirectory(path)` 取得真实路径。`scanModules()` 和 `resolveModuleFiles()` 已使用该入口。macOS 原子切换根链接时，根 `realpath` 的 `EINVAL` 最多重试两次。若重试报告 `ENOENT`，则保留第一次的 `EINVAL`。其他错误或重试耗尽时的错误直接传播。

已有构建清单时，用 `resolveModuleFiles(options, paths)` 按 `/` 分隔的路径直接检查所列文件。它沿用后缀、扩展名和目录内符号链接规则，调用方对照返回记录报告清单中缺失的必需文件。

调用方需要复用外部扩展名或清单配置时，分别用 `prepareModuleExtensions(value)` 和 `prepareModulePaths(value, { unique? })` 做一次字符串列表校验，原样传递冻结的返回值。`unique: true` 时保留每个路径首次出现的顺序。
