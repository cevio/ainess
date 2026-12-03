# @ainess/create 开发指引

命令、公开函数、生成目录和验证方式见[使用手册](README.md)。

- `createProject()` 对选择项去重，按固定顺序装配模板，先确认目标目录可用，再解析依赖、检查路径和生成文件。`src/cli.ts` 用 Commander 解析输入、显示帮助和设置退出码，调用同一个函数。
- `templates/base/` 提供公共 Model 示例，其他模板目录保存各自的源码。配置、依赖、TypeScript 编译范围和说明书分别生成一份。`gitignore` 在复制时写为 `.gitignore`，随包分发的模板由 `files` 声明。
- Ainess 路由源码共用 `src/controllers/`，HTTP 与 RSC 使用 `.controller.ts(x)`、Micro 使用 `.rpc.ts`、WebSocket 使用 `.ws.ts`。有 RSC 时 `buildWeb()` 构建共有的 HTTP Controller 和 `src/view/` 下的视图。服务器编译产出 RPC、WebSocket 和 Model。Next 用应用根目录作为项目目录，从 `src/app/` 发现页面，使用根目录的 `tsconfig.next.json`。
- 所有项目用 `@ainess/model` 导出的 `models` 装配当前服务端发布的 Model。`build-server.mjs` 为每次编译分配 `dist/server/build-*`，编译和目录准备完成后原子替换 `dist/ainess.config.js`。失败时清理本次输出，运行中的应用使用启动时的产物。HTTP、Next 和 RSC 共用 HTTP 入口。WebSocket 可复用该入口或独立监听。Micro 用自己的 TCP 入口登记业务服务。
- 每次生成查询 npm `latest`，按已选包对共享运行时的依赖约束取兼容版本。React、React DOM、RSC 运行时使用同一个版本，Next 按这个共同版本选择兼容发布。Registry 连接失败、HTTP 408、429 或 5xx 时重试一次。解析失败发生在写入项目之前，目标文件以独占写入方式创建。
- 运行 `pnpm test` 检查 31 种非空组合、版本解析和同时创建同一目标的行为。构建 creator 和 CLI 后执行 `pnpm --filter @ainess/create test:packed`，安装两者的实际 tarball 和生成项目的依赖，验证单项、多选、环境文件、请求及退出。
