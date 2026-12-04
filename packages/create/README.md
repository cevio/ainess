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

`src/models/app.model.ts` 提供 `models.app.status`，示例健康检查在收到请求时查询并调用这个操作。操作不可用时，示例健康检查返回 `503`，HTTP 与 RSC 的其他路由照常服务。可以删除示例 Model 和健康检查 Controller，再构建并启动自己的路由。`pnpm start` 通过 `ainess-start` 启动应用，用 `Ctrl+C` 等待入口和插件清理。生成项目的启动命令依赖 `@ainess/app-start`。需要额外运行独立注册中心或配置中心时可以安装完整 CLI。 [Model 装配](../model/README.md#按目录装配) · [启动命令](../app-start/README.md) · [服务命令](../cli/README.md)

## 多选装配

`.controller.ts(x)`、`.rpc.ts` 和 `.ws.ts` 共用 `src/controllers/`，由各自后缀加载。启用 RSC 时由 `buildWeb()` 编译整组 HTTP Controller，HTTP API 和页面在同一批注册。Next 处理共享 HTTP 入口上未匹配的请求。WebSocket 认领命中业务路径的 Upgrade，Micro 在 TCP 入口登记服务。 [RSC 构建](../rsc-client/README.md#构建) · [Next 分流](../http-next/README.md#选项与分流) · [WebSocket 共享端口](../websocket/README.md#挂载到-http) · [Micro 登记](../micro/README.md#启动业务监听器)

HTTP 可设 `HTTP_HOST`、`HTTP_PORT`。独立 WebSocket 可设 `WEBSOCKET_HOST`、`WEBSOCKET_PORT`。Micro 可设 `MICRO_HOST`、`MICRO_PORT`，默认在 `127.0.0.1:3001` 监听，并启动端口 `9900` 的本地 Registry。连接独立 Registry 时设置 `REGISTRY_LISTEN=false`、`REGISTRY_HOST` 和 `REGISTRY_PORT`。

Micro 的注册和 `pnpm check:rpc` 共用项目根目录的 `micro-service.json`，初始服务名为创建时的项目名。修改 `package.json` 的 `name` 后继续使用原服务名。要更换注册名，编辑 `micro-service.json` 后重启服务。只部署构建产物时，将这个文件和 `package.json` 一同部署。

`pnpm build` 为本次应用构建分配新的 `dist/releases/build-*`，生成服务端及所选的 RSC、Next.js 产物。全部成功后原子更新 `dist/ainess.config.js`。每个应用入口从自己的发布目录装配组件，构建失败会清理本次目录并保留上次发布。并发成功的构建各自完成，最后更新入口的一次供下次启动使用。删除 Controller 或 Model 后重建，新启动的应用从新目录加载。已经启动的进程持有旧发布，等对应进程退出后可清理旧目录。用 `pnpm run -- start --env-file .env` 在导入配置前加载环境变量。 [启动选项](../app-start/README.md#启动应用)

`scripts/build-components.mjs` 记录生成项目选择的 Next 和 RSC 组件。完整的 `pnpm build`、`pnpm dev` 和从 `scripts/build.mjs` 导出调用的 `build({ signal })` 都包含该声明中的组件。原有 `--next`、`--rsc` 或程序中的 `next: true`、`rsc: true` 可显式追加组件。已有项目可以对照同组合的新模板，把 `build.mjs` 和 `build-components.mjs` 一同更新到项目的 `scripts/` 中，原命令可继续使用。

编译期间收到 `SIGINT` 或 `SIGTERM` 时，构建命令等待编译子进程停止，再清理本次尚未发布的目录。取消分别返回状态码 `130` 或 `143`。入口替换完成后，本次发布可用于启动。开发应用启动后，退出信号交给应用进程，由它等待插件清理。开发命令在应用进程退出或启动失败后删除本次开发目录。子进程因信号退出时返回 `128 + 信号编号`。

生产和单项 Next 构建使用本次构建目录下的 `next/` 作为项目目录。它复制 `public/`，并用 Next 的文件追踪复制 `next.config.mjs` 及可追踪的本地依赖。追踪范围取最近的工作区，独立项目使用应用父目录。应用根目录可以通过 `pnpm-workspace.yaml` 的 `packages` 或 `package.json` 的 `workspaces` 声明自身工作区。配置可以用相对路径引用该范围内的兄弟目录，发布副本保留文件之间的相对位置。配置通过文件相对路径计算的 `turbopack.root` 和 `outputFileTracingRoot` 对应原工作区中的目录。Next 从这份配置分别求值构建和生产启动阶段，生产重启继续使用同一发布的配置和静态文件。npm 依赖由应用的安装目录提供。Next 生成的 `next-env.d.ts` 和 `.next/` 也在本次目录中。应用根目录的 `tsconfig.next.json` 通过 `dist/ainess.config.js` 读取当前生产发布的 Next 路由类型，可用 `pnpm exec tsc -p tsconfig.next.json` 验证。

配置追踪范围内的符号链接会指向同次发布中的文件或目录。通过链接加载的模块仍以真实位置解析相对导入。构建含文件符号链接的配置时，宿主须允许创建文件符号链接。

Next 模板使用开发依赖 `yaml` 解析应用根的 pnpm 工作区清单，识别块式、流式和通过 YAML 合并键提供的 `packages` 字符串列表。应用根的 pnpm 文件只配置安装策略时，追踪范围沿用父级工作区或独立应用规则。查找工作区时跳过缺失的 `package.json`，读取或解析失败会报告源文件。

网页模板的 `pnpm dev` 在独立目录构建服务端和所选 RSC，然后用该目录启动开发进程。Next 开发进程直接监听项目根下的 `src/app/`，在本次目录生成开发产物和路由类型，开发配置直接加载这些类型。Next 还会写项目根下的 `next-env.d.ts`，生成的项目已将其加入 Git 忽略列表，开发和生产类型配置均使用各自的声明来源。可用 `pnpm run -- dev --env-file .env` 传入环境文件。修改 Ainess 源码后重新运行开发命令。

网页项目的 `pnpm build:server`、`pnpm build:next` 和 `pnpm build:rsc` 分别构建已安装的组件，并打印 `dist/artifacts/build-*` 下的产物位置。发布应用使用 `pnpm build`。纯服务端项目的 `pnpm build:server` 也可完成发布。

RSC 模板把 `@ainess/rsc-site-build` 作为开发依赖，构建时调用 `buildWeb()`。发布生成的目录后，生产环境可以只安装运行依赖，再用 `pnpm start` 装配 `@ainess/rsc-client`。 [站点构建](../rsc-site-build/README.md)

## 作为函数使用

```ts
import { createProject } from '@ainess/create'

const project = await createProject({ directory: './my-app', templates: ['http', 'websocket'] })
console.log(project.directory, project.templates)
```

`createProject({ directory, templates?, registry? })` 返回 `Promise<CreatedProject>`，包含绝对 `directory`、`name` 和去重排序后的 `templates`。目录可以尚未创建或为空，最后一个路径段用作小写包名。每次创建先查询 registry 的 `latest`，按选定模板的依赖约束取兼容版本。发生冲突时会尝试降低参与冲突的包版本，包括 Ainess 适配器。Next 和 RSC 组合时共享一组 React 运行时。`registry` 可以传 HTTP(S) URL，默认从 `npm_config_registry`、`NPM_CONFIG_REGISTRY` 或公共 npm registry 取值。URL 禁止内嵌凭据。整个请求及正文读取遇到暂时网络故障、超时、HTTP 408、429 或 5xx 时重试一次。格式错误直接报告。

目标非空时在查询 registry 前拒绝生成。未知选项、空模板列表、依赖解析失败或文件写入冲突也会拒绝生成。写入失败时回收本次创建的文件和空目录。

## 验证

```sh
pnpm build
node --test packages/create/test/*.test.js
pnpm --filter @ainess/create test:packed
```

测试检查 31 种组合、版本回退、同时创建同一目标、Commander 入口和编译中断清理。打包测试在本地测试 registry 提供当前构建的应用启动与 CLI 等打包产物，再用打包的 creator 生成独立项目，验证五个单项、`rsc,next`、四项组合和全选。HTTP 项目清空安装目录后重新安装生产依赖，验证实际启动和依赖范围。Micro 项目修改包名后通过 `pnpm check:rpc` 验证真实登记和回显。测试还覆盖构建失败回滚、单项构建、并发发布、开发入口、正常退出和端口释放。
