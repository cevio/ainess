# @ainess/ioredis 开发指引

连接配置和消费示例见[使用手册](README.md)。

- `src/index.ts` 导出 Cordis 运行时插件 `ioredis`。宿主用原生 `RedisOptions` 接入单节点或 Sentinel，用 `{ startupNodes, clusterOptions? }` 接入 Redis Cluster。两种配置互斥。消费插件声明 `inject: ['ioredis']`，通过 `ctx.ioredis` 使用原生 `Redis` 或 `Cluster`。调用模式专用 API 前用 `instanceof` 缩窄类型。
- `/config-center` 公开 `ioredisFromConfig({ namespace, paths })`，返回接收可选 `Partial<IoredisOptions>` 的 Cordis 插件。共享配置适配器先合并 YAML 和应用选项，本地字段可覆盖或补充，`undefined` 沿用 YAML，回调保留引用。Redis 校验合并后的连接与模式字段，再用原生 `ioredis` 提供者在隔离作用域预连。可选宿主依赖配置中心客户端负责 Watch、合并候选、串行发布和停机收尾。只有生效选项变化才尝试切换，候选失败时保留既有客户端。旧绑定退出时复用原生提供者的排空行为，依赖方清理后关闭旧连接。真实 Redis 测试验证覆盖、回调保留、切换、失败、清理期间断线和停机。
- 同一个 Cordis 隔离作用域由一个 Fiber 提供 `ioredis` 服务。插件控制 `lazyConnect`，在 `ctx.effect()` 中发起 `connect()`，失败时关闭连接并回滚服务注册。Cordis 在首次连接就绪后才向消费者注入客户端，并通过 `Fiber.await()` 传播启动错误。原生 `connect()` 只报告连接关闭时，优先保留该次握手已报告的错误。已收到的握手错误在启动同期被卸载时交给 Cordis 日志。
- 首次连接阶段暂停 `retryStrategy`、`sentinelRetryStrategy` 或 `clusterRetryStrategy`，就绪后恢复原生策略。Sentinel 首次发现尝试可遍历配置的发现节点。连接和缓存目录通过 `@ainess/runtime/cordis` 跟踪 Fiber 生命周期。启动期间卸载或替换当前启动会中断旧连接。Redis Cluster 也处理发现未完成或就绪检查失败时原生 `connect()` 仍在等待的情况。退出时保留就绪连接供消费插件清理，并终止失联客户端或 Cluster 节点的队列与重连。Cluster 退出期间停止对失联节点的故障转移等待，健康分片继续提供命令连接。已结束的 Cluster 在依赖方清理期间维持终止状态，最终原生清理前关闭离线排队。提供者等待已打开的节点命令连接关闭。迟到的就绪检查和槽位刷新回调触发的连接与定时器由插件再次清理。
- Cordis 和 ioredis 由宿主提供为 peer dependencies。客户端类型来自宿主所用的 ioredis 版本。工作区使用 ioredis 6.1.0 验证。与 TypeORM 1.1.3 同用时选择受双方支持的 ioredis 5。构建产物 `dist/` 是包的运行时入口和类型声明来源，也是 `pnpm pack` 的文件清单。
- ioredis 6.1.0 的公开声明引用 `redis-errors`，由本包依赖 `@types/redis-errors` 提供类型。使用 pnpm `hoist: false` 的宿主需要直接安装该类型包，以便 TypeScript 从 ioredis 的声明解析到它。
- `@ainess/ioredis/lock` 导出 `createRedisLock`，用 redlock-universal 管理租约。租约时长接受 `3` 到 `2_147_483_647` 毫秒，需要续期时最多为 24 小时。普通和 fencing 模式共享租约键，获取脚本用持有者识别重发并保留原租约。fencing 在同槽脚本中发号，计数器寿命独立于租约。自动续期按单调时钟排程，续期所需的最小剩余 TTL 至少为 1 毫秒，等待确认以已确认的租约期限为上限。手动续期按单调耗时校验确认。获取重试只处理租约竞争。失败报告保留原始原因和实际尝试次数。回调遵守丢锁信号，业务写入端负责比对 fencing token。
- `@ainess/ioredis/rate-limit` 导出 `createRedisRateLimiter`。固定窗口复用 redlimit。令牌桶和精确滑窗用单键脚本，分别保存补充时间和已放行记录。令牌桶只在键缺失时初始化，已有状态损坏时报告 Redis 错误。精确滑窗识别窗口内同一命令的重发，固定窗口和令牌桶的命令重发可能再次消耗配额。入口校验布尔值 `dryRun`，`resetAt` 按调用进程的时钟换算。
- `@ainess/ioredis/idempotency` 导出 `createRedisIdempotency`。工厂校验冲突策略及编解码方法。Quayside 负责请求指纹、TTL、结果回放及持有者校验。占位确认耗时达到租约 TTL 时跳过回调，按持有者尝试释放占位。存储层只提交能无损编码为 UTF-8 的字符串，编码错误交给 Quayside 清理占位。等待走轮询，Cluster 用单键脚本将状态读取固定在主节点。
- `@ainess/ioredis/cache` 提供 `createRedisCache`、`defineCache` 和目录插件 `caches`。`read` 未命中后持租约从主节点复查再回源，`refresh` 与 `invalidate` 复用同一条目的租约。Redis 在同槽脚本内校验持有者并写入或删除值。缺失标记与正常值分开编码，缓存 TTL 由 Redis 管理。
- `caches` 依赖 `@ainess/loader` 扫描和导入缓存定义。批次先校验再注册，失败时回滚。每个条目独立等待业务依赖。消费者声明 `['caches', definition.serviceKey]` 并用 `ctx.caches.resolve(definition)` 取得句柄。条目失活时拒绝新操作、取消回源和租约重试等待，并等待已接收的操作结束。已提交的命令由共享客户端结算。目录 Fiber 托管注册与卸载。
- 四个子入口共用传入的客户端。能力按 `lock:`、`rate-limit:`、`idempotency:` 和 `cache:` 区分逻辑键。宿主在创建 ioredis 实例时配置 `keyPrefix`，由原生客户端应用到命令与脚本的键。能力适配层解析 Lua 整数回包，兼容原生 `stringNumbers`。连接生命周期归提供者。
- 缓存目录使用 `@ainess/runtime/cordis` 复用注入名单校验、类型推导和装配期作用域检查。缓存和幂等都在定义时固定使用通过检查的 codec 方法，保留其接收者。
- 同一 Node.js 运行环境中的同版本安装共用缓存定义协议。`resolve()` 按实际注册的定义对象确认句柄归属。
- 启动中通过 `Fiber.update()` 切换缓存目录时，启动中断钩子取消旧装配。Loader 继续观察已开始的原生导入，新目录可独立就绪。
- 根目录的 `pnpm test` 验证连接和能力契约。真实单节点用例需要支持 Unix socket 的 `redis-server`，集群用例还需要 `redis-cli`。集群用例启动三个主节点，检查跨槽路由、能力键前缀和关闭顺序。
