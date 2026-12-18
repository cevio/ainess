---
name: ainess
description: 按包选择、接入和验证 Ainess。用于生成项目、装配 Cordis 应用、通过 CLI 启停、接入 HTTP、Next.js、React Server Components 构建与运行、WebSocket 服务端、透明代理与重连客户端、Model、TypeORM、Redis、TCP RPC、Registry 服务发现、Micro 和 YAML 配置中心，以及复用目录加载能力。
---

# 使用 Ainess

接入已有应用时，核对依赖和项目指引，沿用其 `ainess.config` 或 Cordis 装配方式。下表链接到随技能安装的包级参考。每份参考说明公开入口、宿主依赖、接入示例和资源清理，并链接到包手册。

## 选择包

| 包 | 使用场景 |
| --- | --- |
| [@ainess/framework](references/framework.md) | 用 `defineService()` 声明目录服务，与 Cordis 插件同组装配，按数组顺序启动入口并管理停机。 |
| [@ainess/app-start](references/app-start.md) | 用 `ainess-start` 启动配置应用，加载环境文件并处理退出。 |
| [@ainess/cli](references/cli.md) | 用 `ainess` 启动配置应用、TCP 注册中心或 YAML 配置中心。 |
| [@ainess/create](references/create.md) | 生成带 Model 和服务目录的新项目，多选 HTTP、RSC、Next.js、Micro 和 WebSocket。 |
| [@ainess/http](references/http.md) | 装配 Koa 中间件、Controller 和 HTTP 监听器，支持配置中心选项切换。 |
| [@ainess/http-next](references/http-next.md) | 在同一 HTTP 监听器上提供 Ainess API 和 Next.js。 |
| [@ainess/rsc](references/rsc.md) | 加载独立构建，处理 RSC 渲染和 Server Functions，通过 Worker 或 Micro 输出 Flight。 |
| [@ainess/rsc-build](references/rsc-build.md) | 构建和验证命名 React 入口与 Server Functions。浏览器使用 `.js` ESM，生产模式压缩 JS 和 CSS，按页面请求数和体积合并代码。 |
| [@ainess/rsc-site-build](references/rsc-site-build.md) | 编译 Controller TSX 与布局，发布站点产物。生产构建压缩水合入口和共享运行时脚本。 |
| [@ainess/rsc-client](references/rsc-client.md) | 装配已编译的 Controller 站点，复用路由、布局和水合，可从配置中心更新文档元数据。 |
| [@ainess/rsc-host](references/rsc-host.md) | 在现有 HTTP 服务预挂载或按版本加载独立构建，提供流式 SSR、导航 Flight 和 Server Functions。 |
| [@ainess/rsc-next](references/rsc-next.md) | 在 App Router 页面嵌入独立构建，统一排序 Next 文档脚本。 |
| [@ainess/websocket](references/websocket.md) | 按目录装配 `.ws` 端点，在独立或共享端口提供方法、流和透明反向代理，支持配置中心切换。 |
| [@ainess/websocket-client](references/websocket-client.md) | 从浏览器或 Node.js 调用 WebSocket 方法、接收流、收发事件和自动重连。 |
| [@ainess/websocket-shared](references/websocket-shared.md) | 使用两端共用的 WebSocket 模式、消息和流类型。 |
| [@ainess/model](references/model.md) | 定义和注入领域方法，用 `models` 装配目录，生成类型并分别管理开发和生产清单。 |
| [@ainess/typeorm](references/typeorm.md) | 注入原生 TypeORM 数据源，合并本地与配置中心的选项并预连切换。 |
| [@ainess/ioredis](references/ioredis.md) | 注入原生 Redis 客户端，合并本地与配置中心的选项并预连切换，使用租约锁、限流、幂等与读穿缓存。 |
| [@ainess/loader](references/loader.md) | 为目录插件复用文件扫描、默认导出解码和文件路由。 |
| [@ainess/runtime](references/runtime.md) | 复用退避、计时边界、可取消等待及 Cordis 注入校验和 Fiber 装配。 |
| [@ainess/rpc](references/rpc.md) | 在已知地址上建立可双向调用的 TCP 连接，发送单响应或流式 RPC。 |
| [@ainess/registry-server](references/registry-server.md) | 监听注册中心端口，按连接管理服务登记并提供轮询选址。 |
| [@ainess/registry-client](references/registry-client.md) | 登记、查询和选择服务地址，断线重连时恢复登记。 |
| [@ainess/registry-shared](references/registry-shared.md) | 实现兼容的 Registry RPC 端点或编写协议测试。 |
| [@ainess/micro](references/micro.md) | 按目录装配 RPC 方法，登记和发现服务，并从配置中心更新插件和监听选项。 |
| [@ainess/config-center-server](references/config-center-server.md) | 独立启动向 Registry 登记的只读 YAML 配置中心。 |
| [@ainess/config-center-client](references/config-center-client.md) | 用 `subscribeConfig()` 等待首份配置，以 `onApplyConfig()` 串行应用变更。 |
| [@ainess/config-center-shared](references/config-center-shared.md) | 实现兼容的配置 RPC 端点或编写协议测试。 |

## 可运行示例

按实际接入场景选择示例，可复制整个目录并按其 README 安装和运行。示例索引也提供从本地构建归档安装的步骤。 [示例索引](samples/README.md)

## 组合使用

- 新建项目时用 `pnpm create @ainess my-app --template http,websocket` 生成共享 HTTP 端口的 API 和 WebSocket。 [项目生成与目录](references/create.md)
- 框架先激活 `plugins`，再启动 `entries`。数据库、Model 和 Controller 目录在 `plugins` 装配，监听器在 `entries` 启动。应用进程可用 `ainess-start` 启停。 [应用装配](references/framework.md) · [启动命令](references/app-start.md)
- Controller 在请求边界校验输入，Model 方法通过自己的 `inject` 取得 TypeORM 等依赖。需要在同一端口服务页面时，再为 `httpListener` 装配 Next.js。 [HTTP、Model 和 TypeORM](references/http.md#运行-httpmodel-和-typeorm) · [Next.js](references/http-next.md)
- 用 `defineCache` 声明键、TTL 与回源依赖，用 `caches` 插件装配目录。消费者注入特定缓存的服务键，再通过 `ctx.caches.resolve(definition)` 调用。 [Redis 缓存装配示例](references/ioredis.md#按目录装配并调用缓存)
- 先用 `buildRscModule()` 构建命名 React 入口，再装配 Worker 或 Micro 渲染器。HTTP 宿主负责把请求映射到入口，提供方按构建版本产生 Flight。 [构建一个命名入口](references/rsc-build.md#构建一个命名入口) · [HTTP 与 Worker](references/rsc.md#用-http-和-worker-提供-flight)
- 需要从水合页面调用 Server Function 时，在独立的 `'use server'` 模块导出异步函数。组件属性传递构建限定的引用。HTTP 宿主配置调用路径和授权。 [表单写法](references/rsc-build.md#从组件传递-server-functions) · [函数调用装配](references/rsc.md#用-http-接入-server-functions)
- 需要在 HTTP 应用统一挂载构建、页面和函数时，使用 `mountRscHost()`。水合后，应用可在自己的路由器内调用 `navigate()` 或 `refreshSlot()`。 [宿主装配与路由接入](references/rsc-host.md)
- 页面服务独立发布时，为 RSC Host 提供 `resolveBuild`，按模块和版本加载页面使用的构建及其公开资源。 [运行中接入构建](references/rsc-host.md#运行中接入构建)
- 在 Controller 中直接写 `renderPage(request, <Page />)` 时，通过开发依赖 `@ainess/rsc-site-build` 的 `buildWeb()` 生成发布目录，在 `plugins` 装配 `rscClient()`，复用 HTTP 入口。 [Controller TSX 网站](references/rsc-client.md)
- 已有 Next.js App Router 页面时，用 `prepareRscNextFragment()` 与 `RscNextIsland` 内嵌独立构建。启用全页脚本后置时，将 `withRscNextContentFirst()` 与根布局的 `RscNextDocument` 一起接入。 [Next.js 装配](references/rsc-next.md)
- 在 `websocket` 的 `routes` 选项中装配 `.ws` 目录。独立服务安装 `websocketListener`，共用端口时在 HTTP 应用中安装 `websocketHttp`。用 [`ctx.websocket.proxy()`](references/websocket.md#透明反向代理) 代理已有上游。客户端使用 `connectWebSocketEndpoint()` 调用命名端点。 [WebSocket 端到端](references/websocket.md#按文件装配命名端点) · [重连客户端](references/websocket-client.md)
- 可用 `ainess registry --port 9900` 运行独立注册中心。在 `micro` 中声明 Registry、Controller 目录和服务 ID，`microListener` 在业务端口绑定后登记服务。调用方通过 `ctx.micro` 按服务名访问。应用自行管理连接时可通过 Registry 客户端选址后直连 RPC。 [启动注册中心](references/cli.md#启动注册中心) · [注册与直连](references/registry-client.md) · [目录加载与 Micro 调用](references/micro.md#通过-micro-调用已登记服务)
- 用 `ainess config-center --registry-port 9900` 登记配置中心。在应用的 `plugins` 装配 `micro` 和 `configCenter()`，服务通过 `subscribeConfig()` 等待已校验的首份配置。 [配置订阅与启动示例](references/config-center-client.md#运行-micro-和配置中心)
- 独立 Cordis 宿主先停止入口并等待清理，再卸载根 Fiber。使用 framework 时等待 `running.stop()`。连接、定时器等外部资源由创建它们的插件通过 `ctx.effect()` 管理。

## 开发和验证

1. 根据实际安装版本核对公开入口和类型。在 Ainess 源码检出内遵循仓库和目标包的指引，按需查阅索引和手册。 [文档索引](https://github.com/cevio/ainess/blob/main/llms.txt)
2. 消费插件用 `inject` 声明实际使用的服务。按公开契约校验外部输入，并把请求取消信号传给支持取消的下游操作。
3. 装配变更从应用入口验证请求、相关失败路径和退出顺序。源码仓库遵循项目验收要求，同一环境和版本下已覆盖的集成测试无需重复，补充必要的打包、生产模式或性能验证。
