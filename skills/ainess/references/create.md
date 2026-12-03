# @ainess/create

新建可运行应用时选用。`--template` 支持逗号分隔的 `http`、`rsc`、`next`、`micro` 和 `websocket`，默认 `http`。Node.js 和 pnpm 要求见包手册。

```sh
pnpm create @ainess my-app --template http,rsc,websocket
cd my-app
pnpm install
pnpm build
pnpm start
```

访问 `http://127.0.0.1:3000/api/health`、`http://127.0.0.1:3000/rsc`，或用 `ws://127.0.0.1:3000/ws/echo` 发送消息。用 `Ctrl+C` 等待应用退出。选择 `micro` 时可用 `pnpm check:rpc hello` 测试服务发现及调用。

服务端构建成功后更新 `dist/ainess.config.js`，下次启动使用该次构建的 Model 和路由。用 `pnpm run -- start --env-file .env` 传入环境文件。

路由在 `src/controllers/` 下，HTTP 与 RSC 使用 `.controller.ts(x)`、Micro 使用 `.rpc.ts`、WebSocket 使用 `.ws.ts`。RSC 视图在 `src/view/`，Next 的 App Router 页面在 `src/app/`，Next 配置保存在项目根。每个项目在 `src/models/` 提供 Model 示例，可以通过 `ctx.models` 注入和调用。

在工具中嵌入时，从 `@ainess/create` 导入 `createProject({ directory, templates?, registry? })`。目标目录允许为空或尚未存在，函数返回项目绝对路径、名称和模板列表。生成时查询 registry 的 `latest` 并按共享运行时约束选择兼容发布。 [命令、函数和验证](https://github.com/cevio/ainess/blob/main/packages/create/README.md)
