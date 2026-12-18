# @ainess/http 开发指引

公开接口和路由示例见[使用手册](README.md)。

- `http` 是 Cordis 服务插件。消费插件声明 `inject: ['http']`，通过 `ctx.http.use()` 和 `ctx.http.route()` 注册 Koa 中间件与显式路由。每次注册归调用方 Fiber，卸载时撤销。`ctx.http.route()` 返回该路由的清理函数。Koa 负责请求与响应，find-my-way 负责匹配。
- `ctx.http.routeLiteral(method, path, ...middleware)` 将字面路径及其等效 URI 编码交给同一个 HTTP 路由器处理，沿用其大小写与斜杠配置。请求对象保留原始路径，注册与别名随调用方 Fiber 撤销。Controller 运行时和构建工具可复用 `@ainess/http/controllers` 的 `resolveHttpFileRoute()`。

- `defineController(handle)` 和 `defineController({ schema?, handle })` 都生成路由中间件。带有 `handle` 属性的可调用对象也按配置处理。声明时读取并验证 `handle` 和可选 `schema`，后续请求复用这组配置。`handle` 接收原始 Koa 上下文和 `{ params, query, body }`。提供 Standard Schema 时，先校验一次，再把解析结果作为第二个参数。校验失败抛出 `400`，校验问题附在错误的 `issues` 上。返回值为 `undefined` 时保留 handler 设置的响应。`body` 由前置解析中间件提供。
- Controller 声明通过 `@ainess/runtime` 捕获已校验的 Standard Schema 验证函数和其接收者。验证执行和 HTTP 错误映射由本包负责。
- `@ainess/http/controllers` 的 `loadHttpControllers(ctx, { directory, prefix?, extensions? })` 由消费插件在 `apply()` 中等待。插件声明 `http` 以及各工厂需要的服务注入。默认扫描 `*.controller.js` 和 `*.controller.mjs`。模块默认导出同步工厂，接收调用方 `ctx` 并返回单个 `{ method, middlewares }` 或这些定义组成的非空数组。
- 常规装配把目录配置放在 `HttpOptions.controllers`。`http` 用同一个路由器加载目录，等待工厂依赖就绪和路由注册完成后才公开 HTTP 服务。目录失败通过 `Fiber.await()` 传播，启动期卸载或配置更新触发的重启会取消旧目录装配。
- `httpControllers({ directory, prefix?, extensions?, inject? })` 可作为独立 Cordis 插件挂到已安装的 HTTP 服务。两种配置共用目录实现，通过 `inject` 数组声明该批 Controller 工厂需要的其他服务，并在创建插件时用 `@ainess/runtime/cordis` 校验该数组。
- 同一 Node.js 运行环境中的同版本安装可组合 HTTP 服务、Controller 目录插件和监听器。路由、通配参数和撤销由提供 HTTP 服务的 Fiber 与调用方 Fiber 按各自职责管理。
- 目录装配复用 `@ainess/loader` 的扫描和文件路由语法。先校验整批路径，再导入模块并检查 Controller 定义。文件目录中的 `(group)` 段从 URL 中省略。批量注册归调用方 Fiber，冲突时回滚本批，错误包含文件路径及原因。`[...name]` 只匹配非空剩余路径，并将其作为字符串放在 `request.params[name]`。更具体的通配路由没有剩余路径时，路由器继续寻找同方法的匹配。使用 `@ainess/runtime/cordis` 检查作用域代际。加载期间卸载插件、更新触发重启或撤销必需服务，会结束对旧模块导入的等待，再跳过后续导入、工厂及本批注册。
- `httpListener` 依赖 `http`。应用完成路由装配后再安装监听插件，并用 `Fiber.await()` 等待端口绑定和适配器就绪。可选的 `prepare(server, handleHttp, signal?, bind?)` 可以用 `bind()` 提前取得实际地址。绑定仍由监听 Fiber 管理，就绪前 HTTP 请求和 Upgrade 返回 `503`。启动时验证并绑定 `PreparedHttp` 的请求处理函数、可选回退及清理函数一次，保留适配器对象作为 `this`。无效成员使启动失败，监听器先排空，再调用适配器提供的有效 `dispose`。监听器传入启动信号，取消时结束等待并在迟到结果返回后调用其 `dispose`。迟到的适配器错误通过 Cordis 日志报告，信号原因除外。`ctx.http.address()` 在适配器就绪后返回实际监听地址。
- `onRouteMiss` 随监听 Fiber 生效。请求到达路由器且未匹配时，Koa 中间件链先完成。未接管响应且原始请求流未经消费时，HTTP 才把原生请求和响应交给回退函数。读完空请求也视为消费。匹配路由的响应和中间件主动设置的响应归 Koa 处理。
- `ctx.http.registerUpgrade(handle)` 将协议处理器归属到调用方 Fiber。监听器按请求到达时的注册顺序分发原生 Upgrade，跳过已撤销的处理器。首个同步返回 `true` 的处理方接管 socket。`PreparedHttp.onUpgrade` 处理剩余 Upgrade，未认领的请求返回 `404`，处理器抛错或给出非布尔值时关闭 socket。协议可用共享监听器的 `signal` 感知排空开始。受管处理方可在监听器关闭期限内发送协议关闭帧。回退适配器连接随 HTTP 响应排空后关闭。受管分发独占 Node Server 的 `'upgrade'` 事件，适配器通过公开入口接入。
- 监听 Fiber 管理 Node HTTP Server、连接和关闭期限。应用先等待监听 Fiber 排空并释放适配器，再卸载根 Fiber。启动失败时释放已获取的资源，保留原始错误。已退役的启动发生独立错误时，由 Cordis 日志报告。提供者在准备期间卸载时，监听 Fiber 回收已准备的处理函数。
- `/config-center` 公开 `httpFromConfig(location)`、`httpListenerFromConfig(location)`、`HttpOverrides` 和 `HttpListenerOverrides`，使用可选 peer `@ainess/config-center-client`。`httpFromConfig()` 通过 `switchWithConfig()` 准备隔离的原生路由，适配器持有稳定的公开服务并在旧请求排空后卸载旧路由。`httpListenerFromConfig()` 通过 `applyWithConfig()` 管理入口，只在地址改变时绑定候选。发布候选地址前同步刷新 Upgrade 分发，处理 Node 监听事件回调同步造成的登记变化，再排空旧入口。候选失败保留现用资源。固定初始装配使用原生启动和清理。两种配置入口可以各自与固定参数入口组合。
- 本地 `switchTimeoutMs` 分别限制 HTTP 候选路由准备和旧路由排空。回退处理器接管响应后，路由代际的排空等待即释放该响应，监听器仍持有其连接。本地 `replacementTimeoutMs` 限制后续候选监听的绑定和 `prepare`。两者默认 `30_000` 毫秒。候选超时会释放候选并报告失败，路由排空超时关闭承载未完成旧响应的连接。首次启动使用应用启动期限。监听器复用 Runtime 的绑定比较和启动信号辅助，监听器的响应排空期限仍由 `shutdownTimeoutMs` 控制。
- 启动中撤销 `configCenter` 注入时，`httpFromConfig()` 取消正在等待的子 Fiber。配置中心恢复后，Cordis 可重新激活仍然挂载的适配器。路由排空复用当前请求信号监听断连。适配器在请求上下文外转发时，路由直接监听响应的 `close` 事件。
- `@ainess/http/request-signal` 提供 Node 服务端的 `getHttpRequestSignal()`。监听器为每个请求创建一个信号，响应的 `close` 先于 `finish` 时中止。首个事件负责清理监听器并结束该请求的排空计数。对 HTTP/1.1 流水线请求，监听器按连接跟踪未分配 Socket 的响应，连接关闭时补齐旧版 Node 未发出的关闭通知。Koa 和原生适配器都略过该请求信号本身造成的失败。相同 Node 运行环境中的适配器和已打包模块共享同一个请求异步上下文。请求上下文之外返回 `undefined`。
- 同一子路径的 `bindHttpResponseSignal(body, signal)` 记录流已使用的取消信号。绑定至 HTTP 接管之间，临时监听保留源流实际发出的错误。流正常交给管道或结束时移除临时监听。已关闭且带错误的流仍需等候 Node 派发最后的错误事件，未发送流和绑定流共用这段观察逻辑。同一运行环境中的安装副本通过弱引用表共享信号和接管前的观察结果。
- Koa 入口发送 Node `Readable` 时，HTTP 统一运行 `pipeline`。根据当前请求的 Socket 错误、响应和源流的关闭顺序识别客户端断开。中间件已设置流但尚未返回时，HTTP 观察清理结果，未分配 Socket 的响应和断开后返回的流由 HTTP 销毁，其余由 Koa 销毁。发送期间只在管道回调中过滤断连产生的提前关闭和 Koa 已处理的重复错误。上游、清理和应用独立上报的同码错误仍交给 Koa。HEAD、无响应体状态及其他响应体继续由 Koa 处理。用真实 TCP 关闭和重置验证普通流和绑定流。
- 共享中间件、显式路由和目录路由各自在注册入口校验中间件。每个请求执行它进入 Koa 链时选定的中间件，撤销只影响后续请求。中间件重复调用 `next()` 时，后一调用拒绝。
- Cordis 由宿主提供。包依赖 `@ainess/loader`、`@ainess/runtime` 的 Cordis 装配辅助、Koa、find-my-way 和 `@standard-schema/spec` 类型。运行根目录 `pnpm test` 验证真实请求、Controller 校验与目录装配、并发请求取消隔离、注册归属、启动回滚、Upgrade 分发和关闭顺序。
