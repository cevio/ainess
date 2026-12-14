# @ainess/rsc-site-build 开发指引

公开接口、产物和验证见[使用手册](README.md)。

- 主入口导出 `buildWeb()`、`BuildWebOptions` 和 `WebManifest`。应用只在构建环境安装本包，部署时由 `@ainess/rsc-client` 装配网站产物。
- 编译器在 Controller 及其本地打包依赖中静态发现 `renderPage(request, <Page />)`。Controller 路由投影复用 `@ainess/http/controllers`，目录选择和扫描复用 `@ainess/loader`。页面归属由 Controller 自身和同一次 esbuild 构建的可达输出推导，包含可解析的懒导入。共享中间件的页面从各个可达路由引用，同一路由内去重。同一编译按解析后的页面文件共享源码检查，每个调用保留自己的诊断位置。
- 改写页面 JSX 后，仅在剩余 Controller 代码继续引用该页面绑定的运行时值时保留导入。TypeScript 类型位置复用 Oxc 的节点结构识别，发布测试覆盖 `verbatimModuleSyntax`。
- 网站清单归运行端 `@ainess/rsc-client/manifest`，页面 Flight 编译和目录发布归 `@ainess/rsc-build`。本包编译网站布局和水合入口，用同一名单生成共享 React 入口的 import map 并设置 `browserSharedModules`。其他浏览器依赖随客户端组件编译。本包复制公开资产并组装网站发布目录。输出父目录由应用准备。取消或失败只清理本次暂存目录。
- `NODE_ENV=production` 时，`compileBrowser()` 用 esbuild 的 `minify` 压缩水合入口、布局、共享运行时及其分片。RSC 页面脚本由 `@ainess/rsc-build` 压缩。`publicDir` 保持原样复制。
- Controller 和服务端布局的 Node ESM 产物复用 `@ainess/rsc-build/node-esm`，按部署位置原生加载本地 CommonJS 辅助模块静态引用的外置依赖。
- Controller 编译用 `@ainess/rsc-build/esbuild` 传递插件读取文件时的取消。失败同时包含独立诊断时传播 esbuild 的完整错误。
- 并行构建等待各阶段结束。页面编译因取消结束时，同时发生的公开资产复制错误按原错误报告。清单和包元数据在发布前依次写入，写入失败时清理暂存目录。
- 已知的 React CommonJS 共享入口通过 `'module.exports'` 暴露默认导出的同一模块对象，保留浏览器内两种加载方式的对象身份。
- 应用提供与 RSC 产物兼容的 React 运行时。本包依赖 esbuild、Oxc、`react-is`、HTTP、Loader、RSC、RSC Build、RSC Client 和 RSC Host。用根目录 `pnpm test` 验证源码识别、取消、发布与真实网站装配。
