# @ainess/rsc-client 开发指引

公开入口、可运行装配和验证方式见[使用手册](README.md)。

- `rscClient()` 打开并验证站点 RSC 产物，在同一 `@ainess/rsc` 模块实例中向默认 Worker 与 HTTP 宿主复用句柄，通过 HTTP 字面路由挂载资源。宿主使用另一包实例时会按目录验件。
- 浏览器构建资产和应用公开资产分别校验其在 `client/`、`public/` 中的真实路径。生成的 `renderPage` 调用必须携带 props，页面没有属性时由 `buildWeb()` 提供空对象。
- 网站编译归 [`@ainess/rsc-site-build`](../rsc-site-build/README.md)。本包的 `./manifest` 持有构建器和运行端共享的网站清单契约。旧 `./build` 的 `buildWeb()` 仅返回带迁移指引的拒绝。固定参数运行依赖 HTTP、RSC、RSC Host、Runtime、Cordis 及 React 相关包。`./config-center` 使用可选 peer `@ainess/config-center-client`。
- 发布包明确列出当前运行文件和声明，避免重新构建后将旧编译器残留发布。变更运行文件时同步更新发布文件列表。
- 编译后的 Controller 调用绑定模块、构建和入口。HTTP 路由、校验、Controller 工厂和依赖注入由 `@ainess/http` 拥有。网站插件负责按正确顺序装配 Controller 和资产。应用负责业务数据、权限、页面和共享布局。
- `renderPage()` 在当前 HTTP 请求的装配作用域找到对应发布，委托 `@ainess/rsc-host` 写入首屏 HTML 或 Flight。公开资源来自网站清单和 RSC 清单。SSR 与浏览器共用布局源文件和对应 React 版本。
- 同一个 Node.js 运行环境内的同版安装共享请求页面登记。登记按请求对象和构建标识隔离，中间件在正常完成或失败时释放本次登记。路由和 Worker 仍由各自的 Fiber 管理。
- 公开资源的转义路径按清单精确匹配，传给 HTTP 路由处理 GET 和 HEAD。启动时用与 React 对齐的 `react-is` 校验布局的组件类型。
- `rscClient()` 返回名为 `rsc-client` 的插件，通过 Cordis Fiber 管理注册的路由、静态资源和默认 Worker。传入的渲染器和函数调用器由调用者管理。不要把业务页面、固定路由或注入服务写入网站机制。
- `rscClientFromConfig({ namespace, paths })` 通过 `applyWithConfig()` 更新站点私有的 `title` 和 `lang`，复用固定参数入口的 Worker 和路由装配。站点发布目录、依赖注入和回调由应用提供。请求进入发布的页面登记时随对应构建选取元数据，后续 Controller 和页面渲染使用该快照。校验失败报告错误并保留当前值，依赖撤除或停机时释放订阅及站点装配。站点发布版本由部署切换。
- 网站 Fiber 卸载或 HTTP 请求断开会结束对 `context(request)` 的等待，回调抛出的独立错误交给 HTTP。传入的 `options.signal` 只管理启动。
- 创建插件时复用 `@ainess/runtime/cordis` 校验 Controller 注入名单。准备发布时通过同一入口观察当前及上级 Fiber 的启动中断，也观察依赖撤除。上级配置替换、应用回滚或启动信号取消时结束旧装配的布局和 Controller 导入等待，由 Fiber 回收资源。只识别源于本次 Fiber 的取消，独立的启动错误继续传播。依赖恢复后，未卸载的插件可以重新装配。
- 包内 `node:test` 覆盖产物装配、迁移提示和插件边界。生产 Chromium 用真实首页和商品详情 Controller 验证 SSR、水合和公开资源。
