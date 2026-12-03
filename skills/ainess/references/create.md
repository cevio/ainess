# @ainess/create

新建可运行应用时选用。`--template` 支持逗号分隔的 `http`、`rsc`、`next`、`micro` 和 `websocket`，默认 `http`。Node.js 和 pnpm 要求见包手册。

```sh
pnpm create @ainess my-app --template http,rsc,websocket
cd my-app
pnpm install
pnpm build
pnpm start
```

访问 `http://127.0.0.1:3000/api/health`、`http://127.0.0.1:3000/rsc`，或用 `ws://127.0.0.1:3000/ws/echo` 发送消息。用 `Ctrl+C` 等待应用退出。选择 `micro` 时可用 `pnpm check:rpc hello` 测试服务发现及调用。注册和自检共用 `micro-service.json` 中的服务名，修改包名后仍可调用原服务。部署构建产物时保留这个配置文件。

`pnpm build` 将服务端及所选网页组件写入同一发布目录，全部成功后更新 `dist/ainess.config.js`。`pnpm start` 使用 `@ainess/app-start` 的 `ainess-start` 加载同一次构建的 Model、路由及网页产物。Next 的生产发布也保存 `public/` 和可追踪的本地配置依赖，保留所引用工作区文件之间的相对位置。根目录类型检查从发布入口读取路由类型。`pnpm dev` 监听应用源码并使用独立的开发入口及类型配置。网页项目的单项构建写入 `dist/artifacts/`。用 `pnpm run -- start --env-file .env` 传入环境文件。 [启动命令](app-start.md)

编译期间按 `Ctrl+C` 或发送 `SIGTERM` 会等待编译子进程停止，再清理本次尚未发布的目录。上一次发布仍可启动。

RSC 模板把 `@ainess/rsc-site-build` 安装为开发依赖。先构建，再部署发布目录和生产依赖，通过 `@ainess/rsc-client` 运行站点。 [RSC 站点构建](rsc-site-build.md)

路由在 `src/controllers/` 下，HTTP 与 RSC 使用 `.controller.ts(x)`、Micro 使用 `.rpc.ts`、WebSocket 使用 `.ws.ts`。RSC 视图在 `src/view/`，Next 的 App Router 页面在 `src/app/`，Next 配置保存在项目根。每个项目在 `src/models/` 提供 Model 示例，可以通过 `ctx.models` 注入和调用。

在工具中嵌入时，从 `@ainess/create` 导入 `createProject({ directory, templates?, registry? })`。目标目录允许为空或尚未存在，函数返回项目绝对路径、名称和模板列表。生成时查询 registry 的 `latest` 并按共享运行时约束选择兼容发布。必要时回退冲突包的版本。 [命令、函数和验证](https://github.com/cevio/ainess/blob/main/packages/create/README.md)
