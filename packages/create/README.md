# @ainess/create

生成 TypeScript ESM 应用，可多选 HTTP、RSC、Next.js、Micro 和 WebSocket。每个应用默认装配 Model 目录。

## 创建项目

```sh
pnpm create @ainess my-app --template http,rsc,next,micro,websocket
cd my-app
pnpm install
pnpm build
pnpm start
```

`--template` 默认 `http`。可用逗号分隔名称或重复传递此选项。用 `pnpm create @ainess --help` 查看帮助。应用需要 Node.js 22.13 以上的 22.x 或 24.11 以上版本，以及项目声明的 pnpm 版本。 [pnpm create](https://pnpm.io/cli/create)

| 选项 | 示例源码 | 默认验证方式 |
| --- | --- | --- |
| `http` | `src/controllers/api/health.controller.ts` | 请求 `http://127.0.0.1:3000/api/health`，应得到 `{"ok":true}`。 |
| `rsc` | `src/controllers/rsc/index.controller.tsx` 与 `src/view/` | 打开 `http://127.0.0.1:3000/rsc`。 |
| `next` | `src/app/` | 打开 `http://127.0.0.1:3000/`。 |
| `micro` | `src/controllers/echo.rpc.ts` | 运行 `pnpm check:rpc hello`，通过 Registry 发现服务并收到 `hello`。 |
| `websocket` | `src/controllers/echo.ws.ts` | 连接 `ws://127.0.0.1:3002/ws/echo` 并发送消息。组合含 HTTP 入口时使用端口 `3000`。 |

`src/models/app.model.ts` 提供 `models.app.status`，HTTP 健康检查直接调用这个 Model。用 `Ctrl+C` 等待入口和插件清理。 [Model 装配](../model/README.md#按目录装配) · [CLI 停机](../cli/README.md#等待失败与退出)

## 多选装配

`.controller.ts(x)`、`.rpc.ts` 和 `.ws.ts` 共用 `src/controllers/`，由各自后缀加载。启用 RSC 时由 `buildWeb()` 编译整组 HTTP Controller，HTTP API 和页面在同一批注册。Next 处理共享 HTTP 入口上未匹配的请求。WebSocket 认领命中业务路径的 Upgrade，Micro 在 TCP 入口登记服务。 [RSC 构建](../rsc-client/README.md#构建) · [Next 分流](../http-next/README.md#选项与分流) · [WebSocket 共享端口](../websocket/README.md#挂载到-http) · [Micro 登记](../micro/README.md#启动业务监听器)

HTTP 可设 `HTTP_HOST`、`HTTP_PORT`。独立 WebSocket 可设 `WEBSOCKET_HOST`、`WEBSOCKET_PORT`。Micro 可设 `MICRO_HOST`、`MICRO_PORT`，默认在 `127.0.0.1:3001` 监听，并启动端口 `9900` 的本地 Registry。连接独立 Registry 时设置 `REGISTRY_LISTEN=false`、`REGISTRY_HOST` 和 `REGISTRY_PORT`。

`pnpm build` 将服务端编译到新的 `dist/server/build-*`，成功后原子更新启动入口 `dist/ainess.config.js`。删除 Controller 或 Model 后重建，下一次启动从新目录加载。服务端编译失败时保留上一份入口。用 `pnpm run -- start --env-file .env` 在导入配置前加载环境变量。 [CLI 选项](../cli/README.md#命令)

Next 从项目根构建，使用 `next.config.mjs` 指定的 `tsconfig.next.json`。RSC 的 `dist/rsc/<mode>/current` 指向该模式最后一次成功构建。服务端和 RSC 的旧发布可在对应进程停止后清理。网页模板的 `pnpm dev` 以开发模式运行，Next 管理页面 HMR，Ainess 源码变更可重新执行开发命令。

## 作为函数使用

```ts
import { createProject } from '@ainess/create'

const project = await createProject({ directory: './my-app', templates: ['http', 'websocket'] })
console.log(project.directory, project.templates)
```

`createProject({ directory, templates?, registry? })` 返回 `Promise<CreatedProject>`，包含绝对 `directory`、`name` 和去重排序后的 `templates`。目录可以尚未创建或为空，最后一个路径段用作小写包名。每次创建先查询 registry 的 `latest`，再按已选包的约束挑选兼容发布。RSC 和 Next 组合时使用兼容同一 React 版本的 Next 发布。`registry` 可以传 HTTP(S) URL，默认从 `npm_config_registry`、`NPM_CONFIG_REGISTRY` 或公共 npm registry 取值。Registry 连接失败、HTTP 408、429 或 5xx 时重试一次。

目标非空时在查询 registry 前拒绝生成。未知选项、空模板列表、依赖解析失败或文件写入冲突也会拒绝生成。写入失败时回收本次创建的文件和空目录。

## 验证

```sh
pnpm --filter @ainess/cli --filter @ainess/create build
node --test packages/create/test/create-project.test.js
pnpm --filter @ainess/create test:packed
```

测试检查 31 种组合、版本选择、同时创建同一目标和 Commander 入口。打包测试从当前代码打包并安装 creator 和 CLI，在临时独立项目中验证五个单项、`rsc,next`、原四项组合和全选。应用从环境文件读取监听配置，测试发送实际 HTTP、RPC 和 WebSocket 请求，并检查正常退出和端口释放。
