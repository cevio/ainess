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

`pnpm build`、`pnpm dev` 和程序化调用 `scripts/build.mjs` 的 `build({ signal })` 从生成的 `scripts/build-components.mjs` 取得完整的网页组件集合。更新已有项目时，对照同组合的新模板同步更新这两份脚本。

编译期间按 `Ctrl+C` 或发送 `SIGTERM` 会等待编译子进程停止，再清理本次尚未发布的目录。开发命令等待应用进程退出后回收本次开发目录，启动失败也回收。子进程因信号退出时返回 `128 + 信号编号`。上一次发布仍可启动。

RSC 模板把 `@ainess/rsc-site-build` 安装为开发依赖。先构建，再部署发布目录和生产依赖，通过 `@ainess/rsc-client` 运行站点。 [RSC 站点构建](rsc-site-build.md)

路由在 `src/controllers/` 下，HTTP 与 RSC 使用 `.controller.ts(x)`、Micro 使用 `.rpc.ts`、WebSocket 使用 `.ws.ts`。RSC 视图在 `src/view/`，Next 的 App Router 页面在 `src/app/`，Next 配置保存在项目根。配置追踪范围内的符号链接会指向同次发布中的目标副本，文件链接要求构建宿主允许创建文件符号链接。每个项目在 `src/models/` 提供 Model 示例，可以通过 `ctx.models` 注入和调用。示例健康检查在请求时查询自己的 Model 操作，操作不可用时返回 `503`，其他 HTTP 和 RSC 路由照常服务。可以删除示例 Model 和健康检查 Controller 后重建。

Next 模板使用开发依赖 `yaml` 读取应用根的 pnpm `packages` 列表，支持 YAML 合并键。应用根的 pnpm 文件只配置安装策略时，配置追踪沿用父级工作区或独立应用范围。查找工作区时，已有 `package.json` 的读取或解析错误会报告源文件。

在工具中嵌入时，从 `@ainess/create` 导入 `createProject({ directory, templates?, registry? })`。目标目录允许为空或尚未存在，函数返回项目绝对路径、名称和模板列表。生成时查询 registry 的 `latest` 并按共享运行时约束选择兼容发布。必要时回退冲突包的版本。Registry URL 禁止内嵌凭据。请求或读取正文时的暂时网络故障、超时、HTTP 408、429 或 5xx 会触发一次版本查询重试。格式错误直接报告。 [命令、函数和验证](https://github.com/cevio/ainess/blob/main/packages/create/README.md)
