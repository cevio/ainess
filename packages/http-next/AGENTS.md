# @ainess/http-next 开发指引

共享监听器、分流和重启用法见[使用手册](README.md)。

- `httpNext({ dir, dev, apiPrefix })` 为 `@ainess/http` 的 `httpListener` 提供准备适配器。应用选择 API 前缀，并以完整路径注册 Ainess 路由。前缀按请求目标中的原始路径段匹配，Ainess 与 Next.js 使用同一个 Node HTTP Server。
- `httpNext({ dir, dev, routing: 'koa-first' })` 让请求先完成共享 Koa 链。`apiPrefix` 只适用于前缀分流，在 `koa-first` 配置中提供会抛出错误。HTTP 路由未命中、响应尚未被业务接管且请求流可转交时，由同一监听器交给 Next.js。Controller 或中间件主动产生的 404 由 Koa 响应。请求体解析可以放在各自匹配的路由内。
- Next.js 收到原生请求和响应，管理项目配置、App Router、RSC、Server Actions、静态资源和开发态 HMR。适配器用未绑定端口的 Node Server 收集 Next 原生 Upgrade 回调。业务协议处理器优先，回退仅转交开发态的实际 HMR 路径和应用通过 `shouldForwardUpgrade(request)` 显式交给 Next rewrite 的 WebSocket 请求。适配器在准备阶段从 Next 已加载的项目配置获取 HMR 路径。HTTP 负责响应无人接管的 Upgrade。应用在生产环境先执行 `next build`，再运行 Cordis 入口。
- Node 运行时的 Server Component 和 Route Handler 可通过 `@ainess/http/request-signal` 读取监听器管理的请求信号，并传给支持取消的下游调用。集成测试验证组件读取信号和流式响应断开后的取消。
- 适配器在 Next 初始化前用 HTTP 的 `bind()` 绑定 TCP。直连用实际地址和端口初始化 Next。代理部署由应用传入 `publicOrigin`，适配器用该地址统一 Next 请求 URL 和交给 Next 的转发协议、主机、端口。适配器在 `next.prepare()` 前后检查 HTTP 提供的启动信号。初始化失败或初始化期间取消时回收 Next runtime。正常卸载由监听 Fiber 排空并关闭连接，再调用适配器的清理函数。
- 适配器在同 Node.js 进程内使用与 Next 相同的 `resolve(dir)` 项目键。准备中的项目保留该键，绑定或准备失败并清理后释放。`next.prepare()` 成功后保留到进程退出。重复初始化报告该项目路径并提示用新进程启动。Next 缓存在准备期间产生的部分错误，恢复这些错误需要新进程。Next 16.4.6 默认的开发态 Turbopack 还持有进程级 worker 注册，不同目录的开发项目也需要独立进程。生产重启通过新进程复用原端口。
- `httpFromConfig()` 在现有共享监听器上更新 Ainess 的路由。`httpListenerFromConfig()` 可以提供首次绑定地址。更换同一项目的共享地址会要求再次准备 Next，候选失败时保留活动监听器。共享地址和 Next 项目级配置的变更由新进程接管。
- 适配器使用 `@ainess/http` 的公开契约，Next.js、React 和 React DOM 由宿主提供。`@ainess/websocket` 仅用于测试。根目录 `pnpm test` 用真实 Next 开发项目验证两种分流方式、资源、Server Action、同端口业务 WebSocket、显式 rewrite、带前缀的 HMR 及关闭。
- 两种分流方式的集成测试在独立进程中依次使用同一夹具，兼顾开发构建锁和 Next.js 生产渲染实例的目录级缓存。构建夹具后可设置 `AINESS_TEST_NEXT_PRODUCTION=1` 运行生产集成测试。
- 工作区使用原版 Next.js 16.4.6。应用在 Fiber 清理完成后结束进程，重启时在新进程中创建 Next 实例。集成测试验证 HMR 连接关闭、生产态拒绝同路径重复初始化，以及新进程复用同一端口后仍能提供 Next 响应。
