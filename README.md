# Ainess

Ainess 是一个基于 `@deepseek-ai/cordis` 的 TypeScript ESM monorepo。Cordis 的 `Context` 负责插件组合，`Service` 提供具名服务，`Fiber` 管理插件启动和清理。[Cordis 服务文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cordis-tutorial/03-services.md)、[生命周期文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cordis-tutorial/02-lifecycle-and-effects.md)

## 包索引

| 包 | 用途 |
| --- | --- |
| [@ainess/framework](packages/framework/README.md) | 定义和发现目录服务，装配 Cordis 应用并管理启动、回滚与清理。 |
| [@ainess/app-start](packages/app-start/README.md) | 用 `ainess-start` 启动配置应用并管理进程退出。 |
| [@ainess/cli](packages/cli/README.md) | 通过 `ainess` 命令启动应用、注册中心或配置中心并处理退出信号。 |
| [@ainess/create](packages/create/README.md) | 多选组合 HTTP、RSC、Next.js、Micro 和 WebSocket，生成带 Model 和服务目录的应用。 |
| [@ainess/http](packages/http/README.md) | 接入 Koa 中间件、路由、Controller 及监听器。 |
| [@ainess/http-next](packages/http-next/README.md) | 通过同一监听器提供 Ainess API 和 Next.js 页面。 |
| [@ainess/rsc](packages/rsc/README.md) | 加载独立的 React Server Components 构建，通过 Worker 或 Micro 流式渲染和调用 Server Functions。 |
| [@ainess/rsc-build](packages/rsc-build/README.md) | 将命名 React 入口和 Server Functions 构建为可独立部署的 RSC 产物。浏览器使用 `.js` ESM，生产模式压缩 JS 和 CSS，按页面请求数和体积合并代码。 |
| [@ainess/rsc-site-build](packages/rsc-site-build/README.md) | 将 Controller TSX 和布局编译成可部署的 RSC 站点，生产构建压缩水合入口和共享运行时脚本。 |
| [@ainess/rsc-client](packages/rsc-client/README.md) | 装配已发布的 Controller 站点，运行共享布局、SSR 与水合，可从配置中心更新文档元数据。 |
| [@ainess/rsc-host](packages/rsc-host/README.md) | 在现有 HTTP 服务预挂载或按版本加载独立构建，提供流式 SSR、导航 Flight 和 Server Functions。 |
| [@ainess/rsc-next](packages/rsc-next/README.md) | App Router 页面内嵌独立 RSC 构建及全页 HTML 脚本后置。 |
| [@ainess/websocket](packages/websocket/README.md) | 注册或按目录装配 WebSocket 端点，提供命名方法、事件、流、中间件和可选的透明反向代理。 |
| [@ainess/websocket-client](packages/websocket-client/README.md) | 在浏览器或 Node.js 中调用 WebSocket 方法、消费流、收发事件并自动重连。 |
| [@ainess/websocket-shared](packages/websocket-shared/README.md) | 维护服务端与客户端共用的模式枚举、JSON 帧和流辅助逻辑。 |
| [@ainess/model](packages/model/README.md) | 定义和调用类型化领域方法，装配目录，生成声明和各自的开发、生产清单。 |
| [@ainess/typeorm](packages/typeorm/README.md) | 注入原生 TypeORM 数据源。 |
| [@ainess/ioredis](packages/ioredis/README.md) | 注入原生 Redis 单节点、Sentinel 或 Cluster 客户端，提供租约锁、限流、幂等与类型化读穿缓存。 |
| [@ainess/loader](packages/loader/README.md) | 在消费包中复用模块扫描、导入与文件路由前缀解析。 |
| [@ainess/runtime](packages/runtime/README.md) | 复用退避、计时边界、可取消等待、浏览器取消作用域、Standard Schema 校验与 Cordis 装配辅助。 |
| [@ainess/rpc](packages/rpc/README.md) | 在同一 TCP 长连接两端发起和处理单响应或流式 RPC，支持运行时注册、注销和调用结果观察。[单连接性能实测](packages/rpc/README.md#单连接性能实测) |
| [@ainess/micro](packages/micro/README.md) | 按目录装配 RPC 方法，托管 Registry 连接与登记，按服务名调用并管理连接和熔断。 |
| [@ainess/registry-server](packages/registry-server/README.md) | 提供服务注册、查询和等权轮询选址，按连接管理登记。 |
| [@ainess/registry-client](packages/registry-client/README.md) | 复用 TCP 控制连接登记和发现服务，重连后恢复登记。 |
| [@ainess/registry-shared](packages/registry-shared/README.md) | 维护 Registry 两端共用的 RPC 协议和控制连接参数。 |
| [@ainess/config-center-server](packages/config-center-server/README.md) | 读取与监听 YAML，通过只读 RPC 向内部服务推送配置。 |
| [@ainess/config-center-client](packages/config-center-client/README.md) | 发现配置中心，让服务声明订阅、等待首份配置并串行应用变更。 |
| [@ainess/config-center-shared](packages/config-center-shared/README.md) | 维护配置订阅、快照、增量、路径及分帧协议。 |

仓库内的 AI 开发入口见 [`llms.txt`](llms.txt)。

## 创建应用

```sh
pnpm create @ainess my-app --template http,websocket
cd my-app
pnpm install
pnpm build
pnpm start
```

应用在端口 `3000` 提供 `/api/health` 和 `/ws/echo`，启动时装配 `src/models/` 编译出的 Model。 [模板和组合](packages/create/README.md)

## 本地验证

使用 Node.js 22.x（最低 22.13）或 24.11 及以上版本，以及 pnpm 12.23.0。

```bash
pnpm install
pnpm test
```

`pnpm test` 构建工作区、检查测试类型，并运行真实 HTTP、Next.js、RSC、WebSocket、TCP RPC、Registry 注册发现与内存 SQLite 测试。普通测试同时最多运行四个测试文件，让浏览器进程和本地连接测试在同一轮有足够的运行时间。RSC 浏览器测试使用已安装的 Chrome 或 Playwright Chromium，也可以通过 `AINESS_TEST_CHROMIUM_EXECUTABLE` 指定浏览器路径。本机有支持 Unix socket 的 `redis-server` 时，测试会验证 Redis 单节点的读写、重连和关闭顺序。同时装有 `redis-cli` 时，还会用三个 Redis 主节点验证集群路由。 [RSC 验证方式](packages/rsc-build/README.md#验证)

## 组合使用 RSC

在 HTTP Controller 中用 TSX 写页面时，用开发依赖 `@ainess/rsc-site-build` 的 `buildWeb()` 生成发布目录，再用 `@ainess/rsc-client` 的 `rscClient({ directory })` 装配 Controller、流式首屏和共享布局。 [RSC 与 Next 共用 HTTP 端口](packages/framework/README.md#在同一端口接入-rsc) · [两页网站](packages/rsc-client/README.md)

应用调用 `buildRscModule()` 生成独立构建，再用本地 Worker 或远程 Micro 提供同一个渲染入口。HTTP 宿主选择 URL、页面布局和授权策略，可在同一页面组合多个构建。 [构建示例](skills/ainess/references/rsc-build.md#构建一个命名入口) · [HTTP 与 Worker 装配示例](skills/ainess/references/rsc.md#用-http-和-worker-提供-flight)

使用模块级 `'use server'` 对外提供经浏览器调用的函数。服务端组件经属性传递引用，宿主授权后将请求交给该引用所属的构建，结果沿用 Flight 流。 [表单示例](skills/ainess/references/rsc-build.md#从组件传递-server-functions) · [函数调用装配](skills/ainess/references/rsc.md#用-http-接入-server-functions)

通过 `mountRscHost()` 将多个独立构建挂到现有 HTTP 服务。配置 `resolveBuild` 后，宿主可在运行中按版本加载页面使用的构建和公开资源。首访时 HTML 随各区块就绪陆续送达，组件脚本、Flight 数据和水合入口在正文之后。

水合完成后，应用调用 `navigate()` 一次请求整页的多个 Flight 区块，或用 `refreshSlot()` 只更新一个区块。宿主并行准备各区块的样式，在 React 提交对应视图时切换 CSS。应用路由器管理链接和浏览器历史。 [宿主装配与浏览器调用](skills/ainess/references/rsc-host.md) · [样式何时生效](packages/rsc-host/README.md#样式何时生效)

使用 Next.js App Router 的应用可以在页面里内嵌独立构建。共享监听器的 `withRscNextContentFirst()` 配合根布局的 `RscNextDocument`，让整页 HTML 脚本排到正文之后，并在水合前恢复节点位置。站内切换由 Next 路由处理。 [Next.js 装配](skills/ainess/references/rsc-next.md)

## 通过配置启动

应用安装 `@ainess/framework`、`@deepseek-ai/cordis` 和 `@ainess/http`，在 `ainess.config.mjs` 声明装配项。通过命令行启动时安装 `@ainess/app-start`。下面的应用从编译目录加载 Controller，完成路由注册后监听 HTTP。

```js
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'

export default defineApp({
  plugins: [
    use(http, {
      controllers: {
        directory: new URL('./dist/controllers/', import.meta.url),
        prefix: '/api',
      },
    }),
  ],
  entries: [
    use(httpListener, { host: '127.0.0.1', port: 3000 }),
  ],
})
```

将下面的 Controller 编译到 `dist/controllers/index.controller.mjs`，也可直接把这个文件放到该位置试用。

```js
import { defineController } from '@ainess/http'

export default () => ({
  method: 'GET',
  middlewares: [defineController(() => ({ ok: true }))],
})
```

在应用目录运行 `pnpm exec -- ainess-start`，请求 `http://127.0.0.1:3000/api` 应得到 `{"ok":true}`。用 `--config-file` 指定其他 ESM 配置文件，用 `--env-file` 在导入配置前加载环境变量。程序内可导入同一份配置，调用 `await app.start()`，并在结束时调用返回实例的 `await running.stop()`。 [应用启动手册](packages/app-start/README.md)

`use()` 使用原生 Cordis 插件及其配置。`plugins` 和 `entries` 都用数组声明。Framework 默认从 `src/services` 发现 `defineService()` 定义，与 `plugins` 同组挂载。整组就绪后，按数组顺序逐项启动 `entries` 并等待就绪。关闭时入口先排空，根 Context 再释放服务。 [应用装配与生命周期](packages/framework/README.md)

`defineApp()` 也接受同步或异步配置工厂。Framework 在每次 `start()` 时读取工厂返回的配置，再启动插件和入口。 [配置工厂示例](packages/framework/README.md#配置工厂)

## 组合使用

- Controller 可以把校验后的输入交给 Model，Model 方法通过自己的 `inject` 获取 TypeORM 或其他业务依赖。 [HTTP、Model 和 TypeORM 装配示例](skills/ainess/references/http.md#运行-httpmodel-和-typeorm)
- 用 `defineCache` 声明缓存键、TTL 与回源依赖，在 `caches` 插件装配目录。缓存条目复用 `ioredis` 提供者并独立等待回源依赖。 [Redis 缓存装配示例](skills/ainess/references/ioredis.md#按目录装配并调用缓存)
- 需要同一个端口提供 API 和页面时，在当前的 `httpListener` 入口传入 `prepare: httpNext(...)`，并按项目需要选择前缀分流或共享 Koa 中间件。 [Next.js 装配示例](skills/ainess/references/http-next.md)
- 在 `websocket` 的 `routes` 选项中配置 `.ws` 目录。用 `websocketListener` 启动独立端口，或把 `websocketHttp` 装入 HTTP 应用。用 `ctx.websocket.proxy()` 为本地端点未命中的连接选择上游。命名端点支持收发事件、调用方法和传输流。 [双入口代理示例](skills/ainess/samples/http-websocket/README.md#透明反向代理) · [独立入口示例](packages/websocket/README.md#按目录装配) · [命名端点示例](skills/ainess/references/websocket.md#按文件装配命名端点)
- 应用可以用 `RpcServer` 监听端口，用 `RpcPeer` 建立 TCP RPC 连接。连接两端都能调用对方的方法，传输通过字节窗口和 TCP 背压调度。Registry 和业务 RPC 的连接两端须使用相同的 `HELLO` 布局。Cordis 应用可由创建连接的插件托管其生命周期。 [RPC 协议](packages/rpc/README.md#传输协议) · [Cordis 装配示例](skills/ainess/references/rpc.md)
- 可用 `pnpm exec ainess registry --port 9900` 启动独立 TCP 注册中心。业务 RPC 监听器启动后，用 Registry 客户端登记服务。消费方通过 `discovery.pick({ service, exclude? })` 取得一个地址，直接建立业务 RPC 连接。 [注册中心命令](packages/cli/README.md#启动注册中心) · [注册、发现和直连示例](skills/ainess/references/registry-client.md)
- 在 `plugins` 中用 `micro` 配置 Registry、Controller 目录和服务 ID。应用已有 Registry 提供者时，用 `microWithRegistry()` 共享控制连接。在 `entries` 中用 `microListener` 绑定地址并登记实际端口，消费方通过 `ctx.micro.request()` 按服务名调用。 [同进程装配示例](packages/micro/README.md#快速开始) · [复用 Registry](packages/micro/README.md#复用-registry)
- 用 `pnpm exec ainess config-center --registry-port 9900` 启动远端配置服务。应用装配 `configCenter()`，目录服务通过 `subscribeConfig()` 声明文件、变量和解析规则，在首份快照校验后执行 `setup()`。需要切换在用资源时，可以用 `onApplyConfig()` 登记变更处理。 [启动命令](packages/cli/README.md#启动配置中心) · [跨包示例](skills/ainess/references/config-center-client.md#运行-micro-和配置中心) · [Worker 池示例](packages/config-center-client/README.md#串行应用配置变更)
- TypeORM 和 Redis 可以从各自的 `/config-center` 入口按 `namespace` 和 `paths` 读取连接选项，并通过 `use()` 的第二个参数补充或覆盖。生效选项变化时先建立候选连接，就绪后切换注入并等待旧依赖清理。候选失败时继续使用原连接。 [TypeORM](packages/typeorm/README.md) · [Redis](packages/ioredis/README.md)
- Micro、HTTP 和 WebSocket 的 `/config-center` 入口可分别读取插件配置和监听配置，沿用 `use()` 的本地覆盖规则。HTTP 和 WebSocket 先准备候选服务。Micro 一并校验 Registry、方法和监听器。地址不变时复用原监听，地址变化时先绑定候选。 [Micro](packages/micro/README.md) · [HTTP](packages/http/README.md) · [WebSocket](packages/websocket/README.md)
- 已发布的 RSC 站点可以通过 `rscClientFromConfig()` 切换 `title` 和 `lang`。新请求读取生效值，在途请求沿用各自的快照。更新复用 Worker、路由和 HTTP 入口。站点版本由部署切换。 [RSC 网站配置](packages/rsc-client/README.md#从配置中心更新文档元数据)

## 安装 Agent 技能

在使用 Ainess 的项目中，从包含 `skills/ainess/` 的仓库版本安装 `ainess` 技能。Skills CLI 需要 Node.js 22.20 或以上版本。 [Skills CLI 要求](https://github.com/vercel-labs/skills#install-a-skill)

```sh
npx skills add cevio/ainess --skill ainess
```

测试本地版本时，将 `cevio/ainess` 换成 Ainess 仓库的本地路径。安装后可从技能索引查阅包级参考，也可复制完整项目，按示例 README 安装和运行。 [技能索引](skills/ainess/SKILL.md#选择包) · [可运行示例](skills/ainess/SKILL.md#可运行示例) · [Skills CLI 安装说明](https://github.com/vercel-labs/skills/blob/main/docs/commands.md#skills-add)
