# @ainess/websocket 开发指引

公开类型、两个入口与运行示例见[使用手册](README.md)。

- `websocket` 提供 Cordis 服务 `ctx.websocket`。消费插件声明 `inject: ['websocket']`，用 `route(path, endpoint)` 按原始路径注册端点。路径区分大小写并忽略查询字符串。注册归调用方 Fiber，注销时取消在途握手并关闭该路由在各入口上的连接。
- `ctx.websocket.proxy({ match, resolve })` 与 `WebSocketService.proxy` 共用包根的四个 `WebSocketProxy*` 类型。两个入口在 `[createIngress]` 先选本地精确端点，再按注册顺序同步匹配 HTTP/1.1 WebSocket Upgrade。未命中时保留 socket 和 head，沿用 HTTP 同步分发。宿主负责来源、目标可信性、选址和凭证放行。
- 代理在 `proxy-handshake.ts` 校验客户端、决策与上游握手，`proxy.ts` 用 Node HTTP/HTTPS 拨号。每次认领只用一个握手期限，通过有效的上游 `101` 后，先回复客户端，再把两端预读数据放回对应字节流。双向 pipe 传播背压。禁止记录原始异常中的请求信息、凭证或消息。代理不解帧、不注入心跳、不重试。
- 代理登记由调用方 Fiber 管理。显式撤销与卸载共用清理，取消在途决策和拨号，清理本规则在各入口的连接。关闭单个入口只影响其接入的连接。正常 Close 按字节透传，强制释放只关闭传输。用 `test/proxy.test.js` 和 `test/config-center.test.js` 验证。TLS 夹具的自签名证书和测试私钥仅用于本地回环子进程。
- `WebSocketOptions.routes` 配置 `.ws` 目录和工厂所需的服务。`websocket` 复用目录插件，由 `@ainess/runtime/cordis` 校验显式注入名单，等待依赖和路由注册完成后对外提供服务。目录装配错误经 `Fiber.await()` 传播，启动期卸载或配置更新触发的重启会取消旧目录装配。
- 目录装配取消后停止等待当前模块，跳过旧批次余下的导入、工厂和路由注册。Node 仍可完成已经开始的模块顶层执行。
- 主入口导出 `websocketListener`。它用 Node 原生 HTTP Server 接收标准 WebSocket 握手并监听独立端口。应用等待监听 Fiber 的 `await()`，通过 `ctx.websocket.address()` 查询地址。本地端点使用 `ws`，公共帧使用 `@ainess/websocket-shared`，目录生命周期使用 `@ainess/runtime/cordis`，Cordis 由宿主提供。应用可用 Node.js 类型配置严格检查公开声明。
- 可选入口 `/config-center` 提供 `websocketFromConfig({ namespace, paths })` 和 `websocketListenerFromConfig({ namespace, paths })`。宿主安装并装配 `@ainess/config-center-client`，再按需在 `use()` 或 `ctx.plugin()` 的第二个参数传入本地选项。配置客户端合并选项并管理 Watch、去重和串行应用。WebSocket 负责准备传输与目录、绑定独立监听地址及收尾。服务和监听器可分别采用固定或远端配置。
- 配置适配器在隔离作用域装配原生 `websocket`。候选路由就绪后按注册顺序重放仍生效的手动路由与代理规则并发布，稳定入口委托当前实例完成握手，退役实例清理其连接。两类注册保留调用方 Fiber 的所有权，撤销时清理相关候选和活动实例上的登记。独立监听复用 Runtime 的绑定比较和启动信号辅助。地址变更先绑定候选再关闭旧监听，失败保留原地址。关闭期限变化在同一监听器上生效。停机取消候选并等待连接清理。真实配置中心用例验证同端口切换、路由冲突回退、嵌套参数合并和绑定失败。
- `websocketFromConfig()` 的本地 `switchTimeoutMs` 默认 `30_000` 毫秒。后续候选的目录或依赖等待超时后，卸载候选并保留活动实例，已排队的最新配置可继续应用。首次装配使用应用的启动期限。
- `@ainess/websocket/http` 导出 `websocketHttp`，它声明 `http` 和 `websocket` 两个注入。它在 HTTP 监听器上注册 Upgrade 处理器，匹配后由服务执行同一套握手。`@ainess/http` 由选择挂载的应用提供。端口、关闭期限和未命中回退由 HTTP 入口管理。
- `authorize({ request, signal })` 在升级前执行，允许携带类型化状态，也可返回固定 HTTP 状态拒绝。握手超时、卸载和断连取消信号，异步完成的鉴权结果随已取消的握手作废。`ws` 管理 RFC 6455 校验、消息解析、帧写入和关闭握手。
- 原生路由的 `onOpen` 与 `onMessage` 按单连接顺序执行，每连接拥有独立的有界队列。`send()` 等待本地写入回调。服务关闭时撤销入口和路由的接收能力，取消本地连接信号并发 `1001`，超过所属关闭期限则销毁 socket。收到和发送的消息均保持文本与二进制的区别。心跳定时器随服务 Fiber 清理。
- `defineWebSocketEndpoint()` 提供命名方法、事件和端点中间件。它按 ID 分发调用，由独立异步任务消费流和执行业务。取消调用会结束对异步 Schema 校验和流读写的等待。事件顺序处理，中间件抛错后等待该事件已启动的下游，断连时清空待处理事件。中间件须在执行完成前调用 `next()`。分发器等待中间件启动的下游并传播未处理的异常，中间件可处理 `await next()` 的异常。未调用 `next()` 则拦截事件或让方法返回 `REQUEST_BLOCKED`。错误观察回调异步运行。`defineWebSocketMethod()` 推导启动参数与分片的 Standard Schema 输出类型。
- 方法和事件共用 Schema 选项规则。显式指定具体的 Schema 类型时须传入对应的运行时 Schema，事件处理器按校验后的输出类型接收数据。调用完成时先释放尚未消费的上行数据，再发送终态帧，迟到的分片按已结束的调用处理。
- Schema 声明通过 `@ainess/runtime` 捕获验证函数和其接收者，为方法启动数据、流分片和事件复用。入站字节与排队消息使用 `@ainess/websocket-shared` 的容量计量，服务端拥有超限后的连接策略。
- 调用取消后，异步处理器交出的响应流由端点通过迭代器的 `return()` 发起清理，跳过分片读取。等待迭代器关闭的过程独立于调用名额的释放。迟到的独立响应流读写和迭代器清理故障交给 `onError`。
- `WebSocketOptions.named` 配置命名端点单条消息、缓冲字节、排队消息与并发调用的有限预算。消息超限向客户端发送 `1009`，缓冲或排队超限使用 `1013`，超过并发调用预算时以 `RESOURCE_EXHAUSTED` 拒绝该次调用。事件与上行分片共用入站队列预算。取消后仍在执行的任务继续占用调用名额，直到任务返回。
- 命名方法只公开具备非空字符串错误码和字符串消息的 `WebSocketEndpointError`。其他异常以 `INTERNAL_ERROR` 结束对应调用，原始异常交给 `onError`。
- 连接、握手或方法取消后，鉴权及原生 `onOpen`、`onMessage` 回调中的独立异常交给 Cordis 日志。已开始的 Schema、命名方法、事件和中间件下游工作的独立异常交给 `onError`。取消信号自身造成的异常结束当前工作。
- `@ainess/websocket/loader` 复用 `@ainess/loader` 扫描 `.ws` 模块。每个文件默认导出同步的端点工厂。返回 Promise 或其他可等待的值会导致装配报错。路径采用静态段、分组目录和 `index`，并使用 WebSocket URL 的路径编码。导入前检查同批冲突，注册失败回滚本批。依赖解析、撤销监听和路由注册使用传入的 Context，装配归调用方 Fiber。
- 目录插件将已编码的路径交给服务注册，手动注册通过 `ctx.websocket.route()` 校验路径。目录与手动注册共用端点检查、注册和清理机制。同一 Node.js 运行环境中的同版本安装可组合服务、端点定义、目录插件和两种监听入口。
- 连接容量、时限、方法表、事件表和中间件链的默认值仅在省略时生效，显式 `null` 会触发对应的入口错误。启动取消时仍报告同期发生的独立绑定错误。
- 在根目录运行 `pnpm test`。集成测试通过开发依赖 `@ainess/websocket-client` 建立真实连接，覆盖双入口共用路由、端口重用、鉴权、中间件、流并发、原生与命名路由的容量上限和 Fiber 清理。Next.js 的同端口 HMR 与业务 WebSocket 用例在 `@ainess/http-next` 集成测试中执行。
