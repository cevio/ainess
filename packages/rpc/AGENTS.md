# @ainess/rpc 开发指引

使用示例、公开接口和线协议见[使用手册](README.md)。

- 本包提供固定二进制协议上的 TCP 点对点 RPC。公开入口为 `@ainess/rpc`。应用用 `RpcServer.listen()` 建立监听器，用 `RpcPeer.connect()` 拨号，监听端用 `onPeer` 取得同一连接的另一端。两端的 `RpcPeer` 都可以发起和接收调用。`RpcClient` 是 `RpcPeer` 的别名。业务方法、服务发现、业务对象编码与应用装配由调用方负责。运行时使用 Node.js 原生 API。
- 调用方按字符串方法名调用，用 `request()` 接收单响应，用 `stream()` 接收流式响应。省略请求数据时可直接在方法名后传入选项，处理函数收到长度为 0 的 `Uint8Array`。选项 `input` 提供独立可取消的上传源。处理函数通过 `input.stop()` 只结束上传方向，响应仍可继续。处理函数可用 `peer` 在同一连接上发起反向调用。
- 可选的 `RpcCallOptions.beforeResponse` 在接纳每个有效的 `DATA` 和成功 `END` 前同步检查。检查抛错、取消调用或关闭连接时，丢弃当前帧。仍在使用的连接回收该帧占用的接收额度。对端 `ERROR` 走远端错误处理路径。
- 可选的 `RpcCallOptions.onResponse` 按接收帧的顺序报告首个成功响应，`onFailure` 报告已开始调用的终止错误。失败来源区分对端错误帧、传输失败和本端调用失败。`sentAt` 表示本端提交 `OPEN` 到 socket 的单调时间，`responseStarted` 表示失败前已接纳流式响应数据。本端经调用信号取消时，错误的 `cause` 保留信号原因。调用结果由 Promise 或迭代器报告。
- 拨号端可用 `defaultTimeoutMs` 设置该端点发起调用的默认时限，在 `connect()` 中校验。每次调用只校验显式的 `timeoutMs`。
- `timeoutMs` 和可选的 `openDeadline.at` 在 `OPEN` 提交到 socket 前生效，包括已排队的 `OPEN`。过期帧在扣除窗口额度前丢弃，调用报告本端 `DEADLINE_EXCEEDED`。`openDeadline` 使用本进程的单调时钟，仅约束发送，由调用方管理等待时限。
- 到达 `timeoutMs` 后丢弃成功的响应帧。响应检查执行前和正常返回后都核对 `@ainess/runtime` 的单调截止时间。已开始的检查抛错时报告该检查错误。远端 `ERROR` 按既有远端错误路径处理。
- `peer.register({ name, mode, handle })` 注册当前连接的方法，`server.register()` 注册监听器共享的方法。连接专属方法优先于同名共享方法。方法名在各自的注册表内唯一，区分大小写，UTF-8 编码长度为 1 至 255 字节。预注册列表使用相同校验。目录加载可用 `prepareRpcMethod(name)` 在导入前校验名称，导入后校验定义并生成冻结方法。注册表复用本包准备的方法，始终检查关闭状态及重名。分派直接调用已捕获的处理函数，并保留原定义作为接收者。注销函数立即移除该注册，等待已接收的处理函数与响应流完成清理，可重复调用。同名方法可在旧注册等待清理期间重新注册。
- 帧头定长 12 字节，消息体有独立长度。TCP 解码消费完整帧并保留半包。双方交换 16 字节 `HELLO`，依次公布单帧消息体上限、连接级短消息窗口、连接级流式窗口和单调用流式窗口，字段均为 `u32`。`OPEN` 消息体依次包含单字节方法名长度、UTF-8 方法名和请求数据。拨号端发起调用时使用递增的奇数 ID，接入端使用递增的非零偶数 ID，0 保留给连接级帧。收到超长、非法或截断的帧时结束对应连接。
- 同一连接允许在途调用数随负载增长，传输通过字节窗口和 TCP 背压调度。连接级短消息和流数据额度分别计算，流数据还受调用级额度限制。取消调用时丢弃仍在排队的响应帧，包括方法拒绝产生的错误帧。
- `peer.remainingOutgoingCallIds` 暴露此端点尚可分配的调用 ID 数量。每个 ID 在连接上只分配一次。ID 耗尽或端点开始关闭时返回 0，连接池可据此排空和轮换连接。耗尽后的本地调用以 `RpcCallIdsExhaustedError` 报告，沿用 `RpcError` 的 `RESOURCE_EXHAUSTED` 错误码。线协议仍按错误码和消息报告对端错误。
- 在同一 JavaScript 全局环境加载采用相同错误约定的多份 RPC 安装时，通过构造器记录识别真正的 `RpcError` 和 `RpcCallIdsExhaustedError`。响应编码仍校验 RPC 错误码，接收端按线协议重建普通 `RpcError`。
- `rpcPayloadLimit(method?)` 提供编码器和分帧逻辑使用的载荷上限。指定方法名时扣除初始请求的 UTF-8 方法名前缀，省略时返回单帧消息体上限。
- `prepareRpcDialAddress()` 一次取值和校验，返回冻结的拨号地址，非法字段抛出带描述的 `TypeError`。`connect()` 复用已准备地址，直接收到非法地址时报 `INVALID_ARGUMENT`。`rpcAddressKey()` 以原始主机与端口生成精确标识。`listen()` 校验显式主机和端口，空字符串允许通配监听，端口 0 由系统分配。调用时限复用 `@ainess/runtime` 的定时器范围校验。
- 单调用流式窗口和 TCP 读写高水位均为四个最大帧的总长，窗口按帧头与帧体的总字节数计费。短消息窗口剩余不到四分之三时批量补回。流式额度在消费后累积，达到半窗或可用额度不足一个最大帧时尽快归还，其余情况按 1 毫秒定时器合并更新。`OPEN` 在分配调用 ID 前准备帧体，发送时将帧头写入同一缓冲区。其他小帧合并写入，较大的帧分开提交帧头和帧体。并发小帧可批量发送，发送端受写入背压约束。排队 `DATA` 引用的缓冲区超过计费字节数四倍时，复制到独立缓冲区以限制队列内存占用。
- 从对端公布的连接级流式额度中为响应保留最多一个最大帧的空间。保留后仍允许上传一个最大帧。额度不足的 `DATA` 直接入队。受共享额度限制的上传等窗口更新或较早的阻塞帧取消后继续调度，已满足发送条件的响应可以先发。同方向仍为最早满足调用级额度的帧累积共享额度。
- `listen()` 等待端口就绪。`signal` 可取消正在启动的监听，成功返回后由 `server.close()` 管理。`connect()` 先拨通 TCP，再用同一个 socket 初始化 RPC 并完成 `HELLO` 握手。两阶段共用从拨号开始计的 10 秒时限。拨号端在初始化 RPC 和接纳 `HELLO` 前检查时限，到期关闭连接。完整但不兼容的 HELLO 以 `INVALID_ARGUMENT` 拒绝。可用 `signal` 取消任一阶段。拨号和监听启动被取消时，`CANCELLED` 的 `cause` 保留信号原因。接入端在握手后和分派首个入站调用前同步执行 `onPeer`。响应流在首次读取时启动，提前退出响应迭代或调用迭代器的 `return()` 会取消调用。`peer.close()` 关闭当前连接并清理其两个方向的调用，`server.close()` 关闭监听和接入连接。关闭操作可重复调用。
- 拨号端和接入端都启用 TCP KeepAlive，首次探测的空闲阈值默认为 30 秒。`connect()` 和 `listen()` 在启动入口校验可选的 `keepAliveInitialDelayMs`，由应用为相应连接设置首次探测时机。`peer.onClose()` 在端点终止在途调用后异步通知 `RpcCloseInfo`，关闭后订阅也会收到通知。每个订阅最多执行一次，返回的函数可取消尚未执行的通知。通知原因取决于本端观测，应用管理连接表和重连。
- `resolveKeepAliveInitialDelay(delayMs?)` 在读取候选配置时复用启动时的校验及默认值。`server.setKeepAliveInitialDelay(delayMs?)` 更新后续接入连接的阈值。已有连接继续使用建立时的阈值。
- `peer.localAddress` 提供创建该 TCP 端点时的本地 IP，供应用片段做本地网卡选择。
- 局部验证时在根目录运行 `pnpm --filter @ainess/rpc... run build` 和 `node --test 'packages/rpc/test/*.test.js'`，覆盖拆帧、真实 TCP 调用和生命周期。整仓验收可直接运行 `pnpm test`。
