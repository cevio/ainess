# @ainess/rsc-client 开发指引

公开入口、可运行装配和验证方式见[使用手册](README.md)。

- 网站构建器从 Controller 的直接 JSX 调用发现页面。扫描期间不执行 Controller 工厂。文件扫描和路径来自 `@ainess/loader`，生成的页面适配器通过 `@ainess/rsc-build` 构建。
- 编译后的 Controller 调用绑定模块、构建和入口。HTTP 路由、校验、Controller 工厂和依赖注入由 `@ainess/http` 拥有。网站插件负责按正确顺序装配 Controller 和资产。应用负责业务数据、权限、页面和共享布局。
- `renderPage()` 在当前 HTTP 请求的装配作用域找到对应发布，委托 `@ainess/rsc-host` 写入首屏 HTML 或 Flight。公开资源来自网站清单和 RSC 清单。SSR 与浏览器共用布局源文件和对应 React 版本。
- 公开资源的转义路径按清单精确匹配，传给 HTTP 路由处理 GET 和 HEAD。启动时用与 React 对齐的 `react-is` 校验布局的组件类型。
- `rscClient()` 返回名为 `rsc-client` 的插件，通过 Cordis Fiber 管理注册的路由、静态资源和默认 Worker。传入的渲染器和函数调用器由调用者管理。不要把业务页面、固定路由或注入服务写入网站机制。
- 准备发布时观察 Fiber 卸载和依赖撤除。应用回滚或启动信号取消时结束布局和 Controller 导入等待，由 Fiber 回收资源。依赖恢复后，未卸载的插件可以重新装配。
- 包内 `node:test` 覆盖静态识别、构建失败、产物和插件边界。生产 Chromium 用真实首页和商品详情 Controller 验证 SSR、水合和公开资源。
