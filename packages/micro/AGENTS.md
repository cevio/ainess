# @ainess/micro 开发指引

公开接口、目录装配、选址行为和使用示例见[使用手册](README.md)。

- 本包负责业务 RPC 目录装配和监听、Registry 装配、远程服务调用、业务连接复用及实例熔断。`micro` 按 `MicroPluginOptions.registry` 创建控制连接，并可托管同进程 Registry 服务端。`microWithRegistry(options?)` 注入已装配或稍后安装的 `registryClient`，控制连接归该服务的提供者。两种入口共用业务客户端和目录装配，提供 `ctx.micro`。业务插件声明 `inject: ['micro']`。程序化的 `createMicroClient(options)` 接受调用方提供的 `MicroDiscovery`。
- 两种插件选项的 `controllers` 使用同一目录插件，并等工厂依赖和方法列表就绪后完成装配。启动期配置更新触发重启时取消旧装配并释放对应资源。`services` 声明 Registry 服务 ID，通过 `ctx.microServices` 提供，与 RPC 方法前缀独立。
- `@ainess/micro/controllers` 的 `loadMicroControllers(ctx, { directory, prefix?, extensions? })` 为调用方生成 `readonly Readonly<RpcMethod>[]`，每个方法记录由 RPC 准备并冻结。默认扫描 `*.rpc.js` 和 `*.rpc.mjs`。模块默认导出接收传入 Context 的同步工厂，返回一个由 `RpcMode` 区分的 `{ mode, handle }` 定义。调用方声明工厂所需的注入，所属 Fiber 管理加载生命周期。
- 发布方法前复核作用域仍有效。装配已经失败时，释放临时监听期间的卸载或依赖变更保留原来的失败原因。
- 同一入口的 `microControllers({ directory, prefix?, extensions?, inject? })` 生成 Cordis 目录插件，并在成功加载后提供 `ctx.microControllers`。`inject` 沿用 Cordis 的依赖声明格式。每个隔离作用域安装一个提供者，停用时由 Cordis 回收注入。
- 主入口的 `microListener` 注入 `microControllers` 和 `registryClient`，从 `micro.services` 取得服务 ID。独立装配 Registry 和目录插件时，可通过 `MicroListenerOptions.services` 提供服务 ID。选项沿用 RPC 的地址、`onPeer` 和 KeepAlive 选项。通配监听在绑定前选定登记使用的本机 IPv4。Registry 登记预先选定的主机和实际绑定端口。`Fiber.await()` 等待绑定及登记确认。登记失败关闭监听，卸载时先注销再关闭。启动时撤销所需服务或卸载入口及其上层 Fiber 会取消尚未完成的绑定。已发出的登记等待结果，确认后按需注销。并发发生的独立 Registry 拒绝继续传播。
- 监听器跟踪本作用域的 `microServices`。服务 ID 变化时依据 Registry 已确认的 ID 串行更新，保留共有 ID、RPC 端口、连接和在途调用。配置被替换时用 `queueSignal` 取消 Registry Client 队列中尚未开始的旧写入。已开始的写入结束后按最新配置处理。注销失败且结果未确认的 ID 保留在清理范围内，最新配置仍需要这些 ID 时重新登记。缺少提供者时使用显式 `MicroListenerOptions.services`，缺少两种配置时暂停 Registry 登记。运行期更新遇到 Registry 暂时不可用、时限错误或本地 `RpcCallIdsExhaustedError` 时持续重试最新配置，配置替换和卸载取消旧配置的退避。
- 更新需要注销旧 ID 时，入口先用 `@ainess/registry-shared` 的登记规则校验新服务列表并准备新增请求，Registry 客户端复用已准备的请求。配置校验失败时保留已确认的登记，后续有效配置仍可更新。
- `listenMicro(options)` 是业务监听和程序化 Micro 服务共用的绑定、登记及关闭入口，只要求 `registry.localAddress` 与 `discovery.register()`、`discovery.unregister()`。仅省略 `host` 时使用非空的 `MICRO_HOST` 或自动选择本机 IPv4。显式空字符串表示通配绑定，地址校验沿用 RPC。自动选址优先使用 Registry 控制连接所用的非环回本端地址，由本机网卡信息补充选址，仅多个候选时调用 `internal-ip`。回退选址过滤 `198.18.0.0/15`，存在多网卡歧义时报告显式主机配置错误。缺省端口由系统在绑定时分配。
- `listenMicro()` 的多次 `close()` 共用同一任务。关闭任务先于注销启动发布，适配器同步通知关闭时也遵守该约定。
- 目录装配复用 Loader。静态段和可选前缀以点连接，省略 `(group)`，`index` 表示所在目录。用 Loader 的 `createFileRouteParser()` 在目录级校验前缀，并复用其解析器。导入前用 RPC 的 `prepareRpcMethod()` 检查方法名，再检查本批冲突，导入后准备方法并交给 RPC 注册表。加载器从调用 `loadMicroControllers()` 时检查生命周期。加载期间如果调用方失去必需服务，或调用方及其上层 Fiber 开始重启或卸载，用 `CANCELLED` 拒绝并跳过后续导入与工厂执行。重启检查依赖仓库固定的 Cordis 4.1 Fiber 生命周期。
- 启动中通过 `Fiber.update()` 切换目录时，使用 `@ainess/runtime/cordis` 的启动中断钩子结束对旧导入的等待。Loader 继续观察原生导入结果，新目录可独立装配。
- 一个客户端内，同服务的并发调用合并选址，地址按原始主机名和端口精确匹配。同地址的拨号任务与可用业务连接可以跨服务复用。业务连接按需建立，超期的握手结果按拨号失败处理。同一连接上的请求通过 RPC 的字节流控调度。调用 ID 耗尽时可为同一地址建立新的连接，旧连接在在途调用完成后回收。
- 共享选址用 `resolveTimeoutMs` 约束最多两次发现及整个连接等待过程，默认取客户端的 `timeoutMs`。第一次连接等待最多使用当时剩余预算的一半，至少 1 毫秒。失败或等待到期时，通过 `exclude` 用剩余预算最多再选一次。第二次发现或等待期间首次拨号成功时，优先复用已就绪连接并取消备用查询或等待。备用查询返回 `null`、查询拒绝或备用连接失败时，可在剩余预算内继续等待已发起的首次拨号。自定义发现地址由 RPC 准备，非法地址以 `INVALID_ARGUMENT` 报告，内置 Registry 复用已准备的地址。`connectTimeoutMs` 约束单次发现和每个实际拨号，包括 TCP 建连和 RPC 握手。按地址共用的拨号也受 RPC 层 10 秒时限与 Micro 客户端生命周期约束。业务 RPC 在该次调用原有时限内最多发起一次。
- 业务熔断按客户端、服务和地址记录，地址级拨号冷却可跨服务共用。按 RPC 失败来源和实际发送阶段记录可用性样本。熔断实例从连接复用和发现候选中跳过。冷却后同实例只允许一个实际业务调用试探，只以该次试探的结果判断是否恢复。
- 服务与地址的关联从确认可用连接时起按 `routeTtlMs` 计时，到期后共用该服务的选址任务。暂时的发现错误，包括 Registry 控制连接因调用 ID 耗尽而轮换，可以在原定的 `staleRouteMs` 期限内复用已经连接且可以承载调用的旧地址。备用发现暂时失败时，优先在剩余选址预算内完成首次拨号。明确的无候选结果不会启用旧路由。刷新某个服务的关联不会关闭其他服务共用的连接。空闲业务连接按 `idleTimeoutMs` 回收，关闭客户端会等待所有业务 socket 完成关闭。
- 每轮选址确认第一个就绪的地址。较早轮次或同轮较迟的拨号可继续完成地址级连接。其他服务仍可复用该连接。
- 调用者取消或单次调用超时只结束该次调用。Micro 根据取消原因转换 RPC 错误。失败观察器内触发的取消保留已确定的调用错误，包括暂停的流恢复读取时报告的错误。发现查询的取消信号通过 `pick(query, options?)` 的 `options.signal` 传给发现端，超过单次发现时限的结果会被丢弃。`micro` 停止时先关闭业务客户端，再释放 Registry 控制连接与本地服务端。直接调用 `createMicroClient()` 的应用管理自己传入的发现对象。
- `stream()` 使用主入口导出的 `MicroStreamOptions`。`timeoutMs: false` 关闭该流的总时限，省略时沿用客户端的 `timeoutMs`。可选 `firstResponseTimeoutMs` 覆盖从首次读取到首个 `DATA` 或正常 `END` 的选址、建连与等待。可选 `readIdleTimeoutMs` 只计首响应后每次 `next()` 的等待，调用方的读取间隔及上传进度各自独立。Micro 的流式时限到期使用 `DEADLINE_EXCEEDED`，并通过 `cause.phase` 区分 `total`、`first-response` 和 `read-idle`。调用者取消使用 `CANCELLED`。Micro 将适用的发送时限通过 `openDeadline` 应用于已排队的 `OPEN`，通过 RPC 的 `beforeResponse` 在接受成功响应帧前检查读取时限。
- `onTiming` 按实际阶段报告 `MicroTimingEvent`。发现和连接等待带本次选址中的尝试序号，备用连接失败后继续等待首次拨号时可报告两次 `connect`，均为 `attempt: 2`。业务 RPC 带方法名并报告单响应结果或首次流读取。失败事件可带阶段原始错误，计时回调的异常或拒绝由 Micro 忽略。RPC 阶段报告失败后，计时回调触发的取消会保留已确定的调用错误。
- 运行时依赖 `@ainess/rpc`、`@ainess/registry-client`、`@ainess/registry-server`、`@ainess/registry-shared`、`@ainess/loader`、`@ainess/runtime` 和 `internal-ip`。运行时包提供启动清理、时限校验和异步取消。Cordis 由宿主提供，framework 用于集成测试。根目录运行 `pnpm --filter @ainess/micro... run build` 后执行 `node --test 'packages/micro/test/*.test.js'`。运行 `pnpm test` 还会检查测试类型和工作区集成。
