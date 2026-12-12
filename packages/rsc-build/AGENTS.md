# @ainess/rsc-build 开发指引

公开接口、产物和命令示例见[使用手册](README.md)。

- 发布暂存目录沿用 `@ainess/rsc/artifact` 的普通文件遍历与 SHA-256 摘要。发布器拥有可公开文件的标记、清单写入和目录原子切换。

- `buildRscModule()` 是应用可直接调用的构建入口。CLI 负责加载配置、传递取消和打印结果，调用同一个函数。
- 用 Oxc 解析 RSC 指令，用 esbuild 发现模块边界并构建服务端、SSR 和浏览器产物。发现阶段只记录客户端模块的依赖边，最终服务端编译按实际导出校验引用，支持 ESM 源项目。生成的渲染入口向 Flight 传递宿主提供的 React ID 前缀。服务端使用稳定的本地引用，Flight 编码器负责加入构建身份。代码加载和浏览器共享 React 归运行时与宿主。
- `@ainess/rsc-build/esbuild` 在编译边界识别同一信号导致的 esbuild 诊断并传播原始取消原因。混合独立错误保留完整诊断。发布器只管理通用目录操作和清理。
- SSR 和浏览器目标都因同一信号停止时，包括从暂存文件写入报告的原生取消，构建交还该信号的原始原因。两个目标的独立失败保留各自错误。
- 模块级 `'use server'` 的异步导出由服务端引用适配，构建清单声明公开函数 ID。客户端和 SSR 产物通过 Flight 收到组件属性里的引用。构建阶段拒绝无法归入该契约的指令位置、导出和跨边界导入。
- 打包 CommonJS 依赖时，`@ainess/rsc-build/node-esm` 的 `nodeExternalRequires()` 复用 esbuild 的外置判定，并按产物位置原生加载静态 `require()` 的外置模块。独立构建和站点构建的 Node ESM 目标都使用该插件。
- 浏览器目标从宿主的 ESM 映射取得共享模块。`browserSharedModules` 为组合构建器提供浏览器专用的精确名单，ESM 导入和 `require()` 转接复用同一份匹配规则，省略时采用默认 React 包及子路径外置策略。
- 使用精确名单时，CommonJS 转接返回 ESM 命名空间。宿主可显式导出 `'module.exports'` 来提供原 CommonJS 值。
- 客户端组件的 SSR 与浏览器编译共用构建启动时的 `NODE_ENV`，缺省值为 `development`。测试通过两端索引检查组件与依赖的环境分支，并以生产模式验证实际水合。服务端入口保留运行时的环境读取。
- 仅在 `NODE_ENV=production` 时优化浏览器产物。首次编译决定外置依赖、逐引用导出和有序的入口样式，压缩 CSS 时保留局部名称。生产流程只对内存中的浏览器 ESM 重新打包并压缩索引，最终发布的文件决定清单、字节数和摘要。
- 以服务端入口和动态导入子树划分客户端引用。仅合并能确认属于同一入口、顶层声明无副作用且初始化依赖一致的模块。保留动态导入目标及其依赖的延迟加载、构建内共享实例、同名导出和实时绑定。消除空文件和纯转发时须同时处理索引、动态引用和许可声明。
- 浏览器索引在组内共享动态导入，成功后复用结果，失败后释放该次 Promise。生成的导出记录保留空原型和只读的实时绑定。跨页共用同一动态服务端模块时仍须区分页面归属。
- 客户端 CSS 使用 esbuild 解析导入、组合和局部名称。局部名称绑定模块 ID、构建 ID 和根相对源路径，SSR 和浏览器使用同一身份。CSS 中的相对资源写入产物，浏览器文件进入公开清单。宿主 URL 由浏览器解析。新构建从浏览器 JS 入口的 `cssBundle` 元数据生成有序去重的 `manifest.styles`，无入口样式时写入空数组。
- SSR 默认保留 JavaScript 可达的文件，浏览器产物继续提供样式及关联资产。依赖动态访问旧私有 SSR 文件布局的应用可设置 `retainSsrCssAssets`。
- 在目标旁生成本次独有的暂存目录。编译成功后按 `@ainess/rsc/manifest` 生成并校验清单，再原子发布。独立构建和网站构建复用 `@ainess/rsc-build/publish`，各自提供父目录、构建回调和错误策略。预检发现已有目标时调用 `outputExists`，并发提交失败时保留 `rename` 错误。并发、取消或失败只清理本次暂存目录。
- 发布函数传播构建和文件操作的原始失败。通过 `@ainess/runtime/abort` 识别调用信号导致的取消，并传播 `signal.reason`。
- 编译器依赖 esbuild 和 Oxc，产物契约由 `@ainess/rsc` 提供。React 及运行时版本与产物的部署方匹配。
- 包级测试覆盖 CLI、纯服务端与交互构建、发布并发和取消。浏览器集成测试用两个独立构建验证 Worker、真实 Registry/Micro、SSR、水合、Server Functions 表单、样式及异步 Flight。
- 生产拆包使用 `test/production.test.js` 和 `test/production.integration.js` 验证。按[验证步骤](README.md#验证)运行两种环境和宿主集成，性能对照使用 `AINESS_RSC_BUILD_BENCHMARK=1`，分开记录原始字节、请求数和交互时间。
