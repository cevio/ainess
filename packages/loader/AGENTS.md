# @ainess/loader 开发指引

模块扫描、导入和文件路由见[使用手册](README.md)。

- `scanModules(options)` 只扫描文件，按相对路径排序返回匹配字面后缀的普通文件。扩展名默认 `.js` 和 `.mjs`，可通过 `extensions` 字符串数组替换。扫描前验证扩展名列表。扫描包含隐藏目录，跳过目录内的符号链接。目录读取失败时拒绝本次扫描。
- `resolveModuleFiles(options, relativePaths)` 按清单顺序检查指定路径，复用扫描的文件和路径规则，同次解析复用沿途目录检查。缺失及不符合规则的条目被跳过，选中路径的其他读错误传播给调用方。
- 文件记录包含绝对路径、以 `/` 分段的相对路径和移除扫描后缀及扩展名的 `stem`。`importModules(files, decode, signal?, options?)` 按传入顺序用原生 ESM 导入所选文件。`decode` 接收默认导出和文件来源，可返回同步或异步结果。可选信号中止后，默认等待当前任务结束，将信号原因抛给调用方并跳过剩余导入。`stopWaitingOnAbort: true` 复用 `@ainess/runtime/abort` 立即结束等待并观察旧任务的结局。导入或解码失败时，错误包含文件路径和原因。`loadModules(options, decode)` 组合扫描与导入。
- 扫描根为符号链接时，原始文件记录的导入绑定扫描时的真实目录。公开的 `absolutePath` 保留调用方路径，供诊断及来源标识使用。
- `parseFileRoute(stem, { prefix?, source? })` 解析静态段、`[name]` 和末尾 `[...name]`。文件目录中的 `(group)` 段从路由中省略，文件名 `index` 表示所在目录。参数重名和其他路径语法错误可以在导入前发现。消费包使用这些路径段组装自己的注册键，并管理注册和卸载。
- 包依赖 `glob` 扫描目录，使用 Node.js 原生文件和 URL API 打开目标目录并导入模块。构建产物 `dist/` 提供运行时和类型入口。运行根目录的 `pnpm test` 验证实际目录扫描、不同后缀复用、导入错误和文件路由语法。
