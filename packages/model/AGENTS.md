# @ainess/model 开发指引

方法定义、目录装配和类型生成见[使用手册](README.md)。

- `models` 提供顶层 Cordis 注册器 `ctx.models`。可在同一插件配置中传入 `ModelLoaderOptions`，用 `directory` 指定目录或用 `config` 读取共享配置。插件启动等待扫描和领域注册，各方法继续独立等待自己的依赖。省略参数时可手动注册。`defineModel()` 声明领域及其方法，注册句柄归调用方 Fiber 管理，`unregister()` 卸载对应领域 Fiber。
- `defineModelOperation({ schema, inject?, execute })` 让每个方法声明必需的 Cordis 服务。创建定义时检查 Schema 接口、执行函数和 `inject` 数组。方法在自己的子 Fiber 中等待依赖，通过点号服务暴露为 `ctx.models.<领域>.<方法>`。消费插件在 `inject` 中声明领域及所需方法的服务键。方法定义使用自有字符串键。
- 入口映射并使用 `inputSchema` 校验业务输入，Model 方法接收解析后的输入和 `ModelCall`。`execute(input, call, dependencies)` 的第三个参数由本方法的 `inject` 推导，条件列表中可能缺席的服务为可选属性。`ModelTypes` 通过 `InferModel` 从 Model 定义获得方法签名。
- 目录中的方法在注册器和自身依赖均就绪后开始接收调用。离开就绪状态时停止接收新调用，清理等待已接收的执行结束。重新就绪会产生新的方法引用。领域卸载回收它的所有方法 Fiber，注册器与其他领域按各自 Fiber 管理生命周期。
- `@ainess/model/loader` 的 `loadModels(ctx, { directory, extensions? })` 复用 `@ainess/loader` 扫描 `*.model.js` 和 `*.model.mjs`。文件默认导出 `defineModel()` 的结果，领域名由定义提供。加载在全部定义检查通过后开始注册，失败或调用方卸载时撤销本批注册。更新配置触发重启、卸载或失去必需服务时，停止等待旧模块导入并跳过后续导入。返回的句柄可以单独卸载领域。
- 同一入口导出用于独立挂载目录的 Cordis 插件 `modelDirectory`，它注入已有的 `models`。两种装配共用加载和注册回滚逻辑。`ModelLoaderOptions` 同时从主入口和 `/loader` 导出。
- 同一 Node.js 运行环境中的同版本安装共用 Model 声明与挂载协议。定义保留实际对象身份，领域和方法随装配 Fiber 管理。
- 类型生成默认从 `.ts`、`.mts`、`.js`、`.mjs` 源文件写入静态类型引用，用定义中的领域名扩展 `ModelTypes`。应用将输出纳入 `tsconfig`。
- `ModelTypes` 的作用域是 TypeScript 编译单元。同仓库中的独立应用各用自己的 `tsconfig.json` 检查，只纳入该应用的 Model 声明。多个独立应用共用一个编译单元时，同名但类型不同的 Model 声明冲突属于已知编译边界，审查时不列为缺陷。
- `@ainess/model/typegen` 提供 `prepareModelBuild(config)` 和 `watchModelTypes(config, onError?)`。前者写入声明并返回构建成功后调用的发布函数，校验失败时保留已发布清单。后者更新声明和 `.ainess-models.dev.json`，返回开发结束时调用的异步清理函数。配置式目录装配默认读取 `.ainess-models.json`，显式设置 `mode: 'development'` 时读取开发清单。
- 监听源码根、Model 目录、解析经过的符号链接及最终目录。链接替换时重绑监听，源码根切换还会重绑扫描和声明输出。源码根暂时消失时保留已有产物并等待恢复。改换目标或关闭时释放旧监听。声明引用保留配置中的模块路径。监听错误回调独立于串行生成队列，回调失败时发出 Node.js 警告，后续生成继续。
- 建立或重绑原生监听后，通过现有防抖刷新补扫一次，补查接入期间可能遗漏的变动。
- Model 刷新时解析配置的声明目录并对实际输出加锁。已发现声明链接切换时重新生成，声明中的模块路径按配置保留。
- 开发清单在解析到的真实目录内完成暂存、替换和清理。写入期间探测到运行时目录切换时，向当前目标补写一次。
- 钩子和 `loadModels(ctx, { config })` 共用 JSON 配置。`sourceRoot` 和 `runtimeRoot` 默认是相对配置文件的 `src` 和 `dist`，`directory` 默认是共用的 `models` 子目录。`declaration` 相对于源码根，默认 `models.generated.d.ts`。配置指向的 Model 目录尚未创建时按空目录处理。
- 共享配置下，声明与 `.ainess-models.json` 由同一次源码扫描产生。多个源码映射到同一运行时产物时，报告冲突并保留既有声明和清单。配置 `.cts` 和 `.cjs` 时支持用 `export =` 绑定 CommonJS Model。运行清单随编译目录发布，loader 据此选择本次构建的 Model，清单中的编译文件缺失时报告具体路径。生成文件使用原子替换，只覆盖本工具生成的文件。监听期间的后续生成串行执行。
- Model 使用 `@ainess/runtime/cordis` 复用注入名单校验、类型推导和装配期作用域检查。类型生成入口使用 `proper-lockfile` 串行执行同一物理声明目录内的跨进程生成与发布。不同声明目录独立协调，应用编译在锁外执行。声明记录产物路径摘要，锁内核对声明并替换生产清单。锁创建时记录文件系统身份，提交、续期及清理使用该身份。接管过期锁前核对观察到的目录身份与更新时间。
- 升级锁协议时，同一物理声明目录内的开发监听和构建进程需一起切换。2.x 到 3.x 的切换步骤见手册。
- 生产构建钩子固定源码根和 Model 源目录的真实路径及目录身份，按配置路径生成声明引用。声明和清单提交前核对两处目录，链接切换或同路径目录被替换时需重新准备构建。生产清单提交前也核对发布时选定的真实运行时目录。生产生成文件优先在输出目录的父目录暂存，父目录无写权限或无法跨文件系统原子替换时，在输出目录内暂存。
- 发布校验和清单加载通过 `@ainess/loader` 直接检查清单条目，保留所列产物缺失的错误。发布前再次扫描准备时的源码目录。Model 文件清单变化时拒绝发布，保留已有清单。Model 声明通过 `@ainess/runtime` 复用 Schema 能力检查。
- Cordis 由宿主提供，Standard Schema 定义方法的输入契约。测试使用 HTTP 和 TypeORM 验证真实入口和依赖切换。运行根目录 `pnpm test` 验证类型生成、注册卸载、目录加载、方法隔离和 HTTP 接入。
