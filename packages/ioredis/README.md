# @ainess/ioredis

把原生 ioredis `Redis` 或 `Cluster` 注册为 Cordis 的 `ioredis` 服务。宿主依赖 `@ainess/ioredis`、工作区所用的 `@deepseek-ai/cordis` 以及 ioredis `^5.11.1` 或 `^6.0.0`。需要兼容 TypeORM 1.1.3 的 ioredis peer 时，选择 ioredis 5.x。

ioredis 6.1.0 的类型声明引用 `redis-errors`，本包依赖 `@types/redis-errors` 提供类型。使用 pnpm `hoist: false` 的 TypeScript 应用还要在宿主直接运行 `pnpm add -D @types/redis-errors`。

## 快速开始

两种装配方式都向消费者提供 `ctx.ioredis`。下面的示例使用 `@ainess/framework`，按连接选项的来源选择一个提供者。 [应用装配](../framework/README.md)

| 配置来源 | 导入路径 | `plugins` 中的安装方式 |
| --- | --- | --- |
| [固定参数](#不使用配置中心) | `@ainess/ioredis` | `use(ioredis, options?)` |
| [配置中心](#从配置中心装配) | `@ainess/ioredis/config-center` | `use(ioredisFromConfig({ namespace, paths }), overrides?)`，并挂载 `configCenter()` |

| 业务入口 | 使用场景 |
| --- | --- |
| `@ainess/ioredis/lock` | `createRedisLock(redis, key, options)` 管理单键租约，返回 `RedisLock`。 |
| `@ainess/ioredis/rate-limit` | `createRedisRateLimiter(redis, options)` 返回 `RedisRateLimiter`，按请求主体扣减配额。 |
| `@ainess/ioredis/idempotency` | `createRedisIdempotency(redis, options?)` 为需要回放结果的操作返回幂等实例。 |
| `@ainess/ioredis/cache` | `createRedisCache(redis, options)` 创建读穿缓存，`defineCache(name, options)` 与 `caches` 负责[按目录装配](#按目录装配缓存)。 |

两种连接入口都由应用显式挂载。业务入口复用调用方传入的原生连接。需要从目录中发现缓存定义时，再装配 `caches` 插件。 [缓存目录装配](#按目录装配缓存)

### 不使用配置中心

直接把连接选项传给主入口的 `ioredis`。在本机有 Redis 监听 `127.0.0.1:6379` 时，把以下内容保存为 `ping.mjs`，运行 `node ping.mjs` 应输出 `PONG`。

```js
import { defineApp, use } from '@ainess/framework'
import { ioredis } from '@ainess/ioredis'

const running = await defineApp({
  services: false,
  plugins: [
    use(ioredis, {
      host: '127.0.0.1',
      port: 6379,
      db: 1,
      retryStrategy: attempts => Math.min(attempts * 100, 2_000),
    }),
  ],
}).start()
try {
  console.log(await running.ctx.ioredis.ping())
} finally {
  await running.stop()
}
```

## 连接选项

从 `@ainess/ioredis` 导入插件 `ioredis` 和类型 `IoredisOptions`。安装时选一种配置形态。

| 模式 | 传给 `ctx.plugin(ioredis, options)` 的配置 |
| --- | --- |
| 单节点或 Sentinel | 原生 `RedisOptions`。省略配置时使用原生单节点默认值。Sentinel 使用 `sentinels` 和 `name` 等原生字段。 |
| Redis Cluster | `{ startupNodes, clusterOptions? }`。`startupNodes` 至少提供一个种子节点。集群路由策略放入 `clusterOptions`，节点认证和 TLS 等配置放入 `clusterOptions.redisOptions`。 |

插件函数 `ioredis(ctx, options?)` 接收 Cordis `Context` 和可选连接参数，返回等待初始化的 `Promise<void>`。直接使用 Cordis 时，通过 `ctx.plugin(ioredis, options)` 安装并等待返回的 Fiber。下面的集群示例要求 `app` 是 Cordis `Context`，客户端从种子节点发现拓扑。

```js
await app.plugin(ioredis, {
  startupNodes: [
    { host: '127.0.0.1', port: 7000 },
    { host: '127.0.0.1', port: 7001 },
  ],
}).await()
```

集群和单节点的顶层选项互斥。缺少 `startupNodes` 或在集群配置中混入单节点选项会导致启动错误。客户端仍来自 `ctx.ioredis`，调用 `nodes()` 等集群专用 API 时，从宿主的 `ioredis` 导入 `Cluster` 并用 `instanceof Cluster` 缩窄类型。`MGET` 等集群多键命令要求相关键位于同一槽位，可用一致的 hash tag 安排需要一起操作的键。 [ioredis Sentinel](https://github.com/redis/ioredis/blob/v5.11.1/README.md#sentinel) · [ioredis Cluster](https://github.com/redis/ioredis/blob/v5.11.1/README.md#cluster)

## 从配置中心装配

应用安装兼容的 `@ainess/config-center-client`，并在同一个 `plugins` 数组中挂载 `configCenter()` 和 `ioredisFromConfig({ namespace, paths })` 返回的插件。下面从 YAML 读取地址，本地指定 `db: 1` 并补充重连回调，连接选项与固定参数示例一致。先把配置中心启动到 `127.0.0.1:9910`，并在其配置目录的 `redis.config.yaml` 中保存以下配置。 [以固定地址启动配置中心](../config-center-server/README.md#为直连客户端固定地址)

```yaml
cache:
  host: 127.0.0.1
  port: 6379
  db: 0
```

把下面的代码保存为 `ping-configured.mjs`，启动 Redis 后运行 `node ping-configured.mjs` 应输出 `PONG`。

```js
import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { ioredisFromConfig } from '@ainess/ioredis/config-center'

const running = await defineApp({
  services: false,
  plugins: [
    use(configCenter({ address: { host: '127.0.0.1', port: 9910 } })),
    use(ioredisFromConfig({ namespace: 'redis', paths: [['cache']] }), {
      db: 1,
      retryStrategy: attempts => Math.min(attempts * 100, 2_000),
    }),
  ],
}).start()
try {
  console.log(await running.ctx.ioredis.ping())
} finally {
  await running.stop()
}
```

单条路径读取一组选项。多条路径各选择一个原生顶层字段，以路径末段为字段名，例如
`[['cache', 'host'], ['cache', 'port']]`。YAML 支持可序列化的单节点、Sentinel 和 Cluster 选项。
可选的 `overrides` 接收部分原生选项，可补上 `retryStrategy` 等 JavaScript 回调。普通对象逐字段合并，
本地定义的值优先，`undefined` 沿用 YAML，数组整体替换。省略 `overrides` 时使用所选 YAML 选项。
合并后校验地址、数据库编号、模式字段和节点形状。连接是否可用由原生 ioredis 初始化确认。

首份配置校验后才开启连接。只有合并后的选项变化才会尝试切换。例如修改 YAML 中已被本地覆盖的 `db` 会继续使用当前客户端。
有效选项变更通过配置客户端串行应用，中途新候选合并到最新一份。候选客户端在独立作用域建连，
已发布的 `ctx.ioredis` 在预连期间继续工作。候选连接失败时报告错误并保留当前客户端。候选就绪后发布新客户端，依赖插件
用旧客户端完成清理，再重新执行装配并注入新客户端。旧客户端在依赖方清理结束后关闭，清理期间掉线时会提前结束队列和重连。
停机时取消订阅和未就绪的握手，等待依赖方清理并关闭连接。 [配置中心客户端](../config-center-client/README.md)

## 就绪与清理

- 在同一 Cordis 隔离作用域内由一个 Fiber 提供 `ioredis`。消费插件声明 `inject: ['ioredis']` 并复用客户端执行命令，避免按请求创建连接。需要订阅或长期阻塞命令时，为它们使用专用连接，并由创建者负责清理。 [ioredis Pub/Sub](https://github.com/redis/ioredis/blob/v5.11.1/README.md#pubsub)
- 插件设置 `lazyConnect: true` 后主动调用 `connect()`，首次连接成功后消费者才激活。启动期间暂停客户端的 `retryStrategy`、`sentinelRetryStrategy` 或 `clusterRetryStrategy`。Sentinel 首次发现可遍历配置的发现节点。所有发现节点均不可达时通过 `Fiber.await()` 报告失败，提供者回收连接和服务注册。首次连接报告关闭时，`Fiber.await()` 会传递客户端已报告的具体握手错误，例如 Redis 认证失败。提供者若同期卸载，卸载前已收到的握手错误由 Cordis 日志报告。
- 首次连接结束后恢复原生重连策略。应用在重连期间按 ioredis 的命令队列、超时和失败策略处理中途断线。服务的初次激活与之后单条命令的成功是两个独立条件。 [ioredis 重连与连接事件](https://github.com/redis/ioredis/blob/v6.1.0/README.md#auto-reconnect)
- 卸载提供者或应用时，就绪的 Redis 连接仍供依赖方清理，之后由提供者断开并等待连接关闭。连接已离线或在清理中断开时，提供者提前结束原生队列与重连，排队的命令会失败。Cluster 在退出期间对失联节点停止重连与故障转移等待，允许健康分片继续处理清理命令。Cluster 已经结束时，清理中的命令直接失败，提供者随后清理集群订阅和槽位刷新。已交付到 Redis 的命令仍可能已执行。卸载或替换仍在启动的提供者或上层插件会中断旧握手。集群的迟到就绪和槽位刷新也由插件处理。

## 租约锁、限流和幂等

三个子入口接收原生 `ctx.ioredis`，共用一个命令客户端。宿主用单节点或 Sentinel 的 `keyPrefix`，或 Cluster 的 `clusterOptions.keyPrefix`，一次配置所有命令的前缀。键形如 `<keyPrefix>lock:…`、`<keyPrefix>rate-limit:…` 或 `<keyPrefix>idempotency:…`。ioredis 添加客户端前缀一次。Cluster 下使用 `app:` 这类不带花括号的前缀，避免干扰多键脚本用来保持同槽的 hash tag。

启用原生 `stringNumbers: true` 时，三个能力按各自接口返回值，原生命令按 ioredis 配置返回字符串形式的整数。Cluster 将该选项放在 `clusterOptions.redisOptions` 中。ioredis 5.11.1 启用此选项后可能漏载槽位，`enableAutoPipelining` 会在访问缺失的槽位时报错。该配置组合已用 ioredis 6.1.0 验证。

### 租约锁

从 `@ainess/ioredis/lock` 导入 `createRedisLock(redis, key, options)`。用已就绪的 Redis 客户端、非空资源键和 `RedisLockOptions` 创建 `RedisLock`。`ttlMs` 是租约时长，接受从 `3` 到 `2_147_483_647` 的整数毫秒。需要续期时，租约时长最多为 24 小时。`fencing` 默认关闭。开启后，租约键与计数器同槽，加锁时原子递增计数器。`RedisLockLease.fencingToken` 是十进制字符串，关闭 fencing 时为 `undefined`，计数器的生命周期独立于租约。严格的业务写入由下游按数值大小原子比较 token。Redis 异步复制发生故障转移时，已确认的锁与计数器写入都可能丢失。 [redlock-universal](https://github.com/alexpota/redlock-universal) · [Redis 分布式锁](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)

- `tryAcquire()` 只尝试获取一次，返回 `Promise<RedisLockLease | undefined>`。锁被占用时得到 `undefined`，Redis 错误抛出。手动持有的租约可用 `renew()` 续期，并在 `finally` 调用 `release()`。两者均返回表示持有者是否仍匹配的 `Promise<boolean>`。续期确认耗时达到 `ttlMs` 时，`renew()` 返回 `false`。
- `withLock(task)` 接收由锁保护的函数，返回回调结果的 Promise。回调接收 `RedisLockScope` 的 `{ signal, fencingToken }`，关闭 fencing 时 token 为 `undefined`。锁用单调时钟安排续期，并在回调结束后释放。自动续期所需的最小剩余 TTL 至少为 1 毫秒。默认额外重试次数 `retryAttempts` 为 `0`，`retryDelayMs` 为 `100`。获取重试只处理租约竞争。命令失败或重试次数用完时抛出 `LockAcquisitionError`，命令错误保存在 `cause`，`attempts` 记录已执行的获取次数。续期失败或已确认的租约到期时仍未收到续期确认，都会触发 `signal`。回调成功后，如果续期已失败或释放返回持有者不匹配，则抛出 `RedisLockOwnershipLostError`。续期失败的原因可从 `cause` 读取。释放成功的响应丢失后，客户端重发也可能收到持有者不匹配的结果。
- ioredis 重发同一获取命令时，仍有效的租约沿用原有效期和 fencing token。

### 限流

从 `@ainess/ioredis/rate-limit` 导入 `createRedisRateLimiter(redis, options)`。工厂接受已就绪的 Redis 客户端和 `RedisRateLimitOptions`，返回 `RedisRateLimiter`。用非空 `name` 标识策略，用正整数 `limit` 设置预算。默认 `fixed-window` 复用 redlimit，按 Redis 时间对齐窗口。`sliding-window` 逐个记录已放行的请求，两者均要求 `windowMs`。设置 `algorithm: 'token-bucket'` 时，`limit` 是容量，`refill: { amount, intervalMs }` 是补充速度。Redis 时钟回拨时，令牌桶可消耗已有余额，补充与过期继续按原补充时间计算。同名同算法的策略共享预算，使用方应采用一致的参数。 [redlimit](https://github.com/iruizsalinas/redlimit) · [Redis 限流算法](https://redis.io/docs/latest/develop/use-cases/rate-limiter/nodejs/)

`consume(subject)` 接收非空的请求主体标识，例如租户 ID，为每次放行原子扣减一个单位。`consume(subject, { dryRun: true })` 查看当前预算。`dryRun` 接受布尔值，省略时为 `false`。返回 `Promise<RedisRateLimitResult>`。`allowed` 表示能否放行，`limit` 为策略预算，`remaining` 为剩余额度，`resetAt` 是 Unix 毫秒时间，`retryAfterMs` 是拒绝后建议等待的毫秒数，放行时为 `0`。`resetAt` 由 Redis 上的剩余时长换算到应用时钟。拒绝时它表示下次可尝试获取额度的时刻。放行时它表示固定窗口结束、滑窗最早命中过期或令牌桶补满的时刻。Redis 错误直接抛出。令牌桶只在键缺失时初始化，已有状态损坏时会报错并保留数据。

如果 Redis 已成功扣减配额，ioredis 因响应丢失而重发命令，固定窗口和令牌桶会再次尝试扣减。精确滑窗会识别仍在窗口内的同一命令重发，保留原有放行记录。

### 幂等

从 `@ainess/ioredis/idempotency` 导入 `createRedisIdempotency(redis, options?)`，传入已就绪的 Redis 客户端与可选 `RedisIdempotencyOptions`，再调用 `execute({ key, payload }, handler)`。同键同指纹回放成功结果，同键不同指纹抛出 `IdempotencyKeyReuseError`，回调失败后可以重新尝试。默认 `namespace` 为 `default`，`lockTtl` 为 30 秒，`resultTtl` 为 24 小时。时长接受毫秒或 `'30s'` 这类字符串。结果默认使用 JSON 编码，也可以传入 `codec: { encode, decode }`。 [Quayside](https://github.com/pinceladasdaweb/quayside)

执行中的重复调用默认抛出 `ConcurrentExecutionError`。`onConflict` 支持 `reject` 和 `wait`，自定义 `codec` 必须同时提供 `encode` 和 `decode` 方法。工厂收到非法策略或编解码配置时抛出 `TypeError`。自定义 codec 使用构造时读取的方法，并保留该对象作为 `this`。`encode()` 的结果必须能无损编码为 UTF-8 字符串，违反该约束会抛出 `SerializationError` 并尝试释放占位。设置 `onConflict: 'wait'` 后，`waitTimeout` 是轮询预算，默认为 10 秒。预算耗尽且仍在等待时抛出 `WaitTimeoutError`。已发出的 Redis 命令受客户端的命令超时设置约束，读到完成记录时可回放结果。

占位确认耗时达到 `lockTtl` 时，按持有者尝试释放本次占位，并在进入回调前抛出 `FencingError`。遇到 Redis 连接故障时，未能释放的占位由 TTL 回收。长任务可以调用回调参数的 `extend()`，旧执行者在租约过期后提交结果也会收到 `FencingError`。提交命令重发时，工厂根据主节点上同一持有者的已存结果确认完成。Redis 存储故障通过调用错误报告，数据库或外部服务的副作用由写入端按业务幂等键保护。

工厂返回 Quayside 的 `Idempotency` 实例。`RedisIdempotencyInput` 可用字符串作显式键，也可用对象。对象的 `key` 是显式键，`payload` 用于生成指纹，未指定 `key` 时可据此派生键。`ignoreFields` 和 `pickFields` 分别用点分路径排除或选择参与指纹的字段。`resultTtl` 覆盖本次结果的回放期限。执行回调接收 `RedisIdempotencyContext`，可通过 `key`、`replayed`、`signal` 获取键、回放状态和取消信号，也可调用 `extend(ttl?)` 续期或用 `doNotStore()` 放弃本次结果的后续回放。 [Quayside 选项和上下文](https://github.com/pinceladasdaweb/quayside)

| 方法 | 调用时机与结果 |
| --- | --- |
| `execute(input, handler)` | 执行或回放单次操作，返回回调结果的 Promise。 |
| `executeWithMetadata(input, handler)` | 需要区分实时执行和回放时使用，返回 `Promise<{ value, replayed, storedAt }>`，其中 `storedAt` 为结果记录的时间。 |
| `get(key)` | 排查或查询指定键的记录，返回包含状态、写入时间 `storedAt` 和到期时间 `expiresAt` 的记录，或 `null`。 |
| `wrap(fn, { key })` | 用 `key(...args)` 为普通函数生成幂等键，返回接收原参数并产生 Promise 的包装函数。 |
| `invalidate(key)` | 返回 `Promise<void>`。删除当前记录，下一次调用可重新获得占位。 |

### 装配示例

本机启动 Redis 后，将以下示例保存为 `redis-primitives.mjs`。运行 `node redis-primitives.mjs` 应输出 `42`。

```js
import { Context } from '@deepseek-ai/cordis'
import { ioredis } from '@ainess/ioredis'
import { createRedisLock } from '@ainess/ioredis/lock'
import { createRedisRateLimiter } from '@ainess/ioredis/rate-limit'
import { createRedisIdempotency } from '@ainess/ioredis/idempotency'

const app = new Context()
try {
  await app.plugin(ioredis, { port: Number(process.env.REDIS_PORT ?? 6379), keyPrefix: 'demo:' }).await()
  await app.plugin({
    inject: ['ioredis'],
    async apply(ctx) {
      const lock = createRedisLock(ctx.ioredis, 'sales:order:42', { ttlMs: 5_000, fencing: true })
      const limiter = createRedisRateLimiter(ctx.ioredis, { name: 'sales.create-order', limit: 30, windowMs: 60_000 })
      const idempotency = createRedisIdempotency(ctx.ioredis, { namespace: 'sales' })
      const quota = await limiter.consume('tenant:example')
      if (!quota.allowed) throw new Error(`Retry after ${quota.retryAfterMs} ms`)

      const input = { orderId: '42', quantity: 1 }
      const result = await idempotency.execute({ key: input.orderId, payload: input }, () =>
        lock.withLock(({ signal, fencingToken }) => {
          signal.throwIfAborted()
          return { orderId: input.orderId, fencingToken }
        }),
      )
      console.log(result.orderId)
    },
  }).await()
} finally {
  await app.fiber.dispose()
}
```

## Redis 缓存

从 `@ainess/ioredis/cache` 导入 `createRedisCache(redis, options)`，用已有的 `Redis` 或 `Cluster` 创建类型化读穿缓存。应用配置中的目录装配使用同一入口的 `defineCache()` 和 `caches` 插件。

| 工厂选项 | 契约 |
| --- | --- |
| `namespace` | 非空字符串，隔离使用相同业务键的缓存。同一逻辑缓存的各个进程使用相同的命名空间和编解码。缓存数据结构发生不兼容变更时，可用新命名空间，旧键由原 TTL 回收。 |
| `key(params)` | 从业务参数生成稳定的非空字符串。多租户业务把租户 ID 纳入键。 |
| `ttlMs` | 正安全整数，指定成功回填的值在 Redis 中的有效期，单位为毫秒。 |
| `negativeTtlMs` | 可选正安全整数，指定数据源返回 `undefined` 时缓存缺失结果的毫秒数。省略时缺失结果在下次读取时重新查询。 |
| `load(params, signal)` | 读取数据源，返回值、`undefined` 或其 Promise。回源可用 `AbortSignal` 在丢失租约时停止。 |
| `codec` | 可选的 `{ encode(value), decode(text) }`，默认 JSON。编码结果须是能无损编码为 UTF-8 的字符串。定义或创建缓存时固定自定义 codec 的方法，并保留原对象作为 `this`。默认编解码会把 `Date` 转成字符串，直接编码 `BigInt` 会抛出错误。需要往返保留这些类型时指定自定义编解码。 |
| `lock` | 可选的租约配置。默认 `ttlMs: 10_000`、`retryAttempts: 50`、`retryDelayMs: 100`。租约时长为 3 毫秒到 24 小时，重试次数为附加尝试计数，重试间隔以毫秒计。 |

入口导出工厂选项 `RedisCacheOptions<Params, Value>`、编解码类型 `RedisCacheCodec<Value>` 和租约选项 `RedisCacheLockOptions`。返回的 `RedisCache<Params, Value>` 有四个方法。Redis 的缺失标记保留 `undefined` 的语义，`null`、`false`、`0` 与空字符串正常作为值存取。

| 方法 | 契约 |
| --- | --- |
| `get(params)` | 读 Redis 一次，返回 `Promise<Value \| undefined>`。 |
| `read(params)` | 返回 `Promise<Value \| undefined>`。未命中时取得该键的租约，再从主节点查一次缓存。仍然未命中才调用 `load` 并回填。 |
| `refresh(params)` | 取得同一租约后直接回源并替换缓存，返回 `Promise<Value \| undefined>`。回源缺失时按 `negativeTtlMs` 缓存缺失，或在省略该配置时删除原值。 |
| `invalidate(params)` | 取得同一租约后删除键，返回 `Promise<void>`。调用可能等待当前持有者完成回源。 |

回填、刷新和失效复用已有租约的获取、续期与释放。值键和租约键共享 hash tag，当前 Redis 主节点在一条 Lua 命令中校验持有者并执行 `SET PX` 或 `DEL`，拒绝已丢失租约的请求提交。同一持有者的写入在租约有效期内重发时，值的 TTL 可从重新执行时起算。Redis 采用异步复制，故障转移时已确认的租约和缓存写入可能丢失。普通缓存读取沿用客户端的 `scaleReads`，启用副本读时会有复制延迟。需要在刷新或失效后立即看到主节点结果时，使用 `scaleReads: 'master'`。客户端 `keyPrefix` 作用于值键和租约键各一次。

租约竞争超出重试次数时抛出 `LockAcquisitionError`，写入时丢失租约可收到 `RedisLockOwnershipLostError`。两个错误类型从 `@ainess/ioredis/lock` 导入。数据源、编解码和 Redis 错误通过相应方法的 Promise 报告。回源失败时已有值按原有效期保留。Redis I/O 受宿主的命令超时与重连设置约束。

### 创建缓存句柄

本机启动 Redis 后，将以下内容保存为 `redis-cache.mjs`。运行 `node redis-cache.mjs` 应输出 `99` 和 `129`。业务插件在自己的就绪周期内创建一次句柄，连接由 `ioredis` 提供者回收。

```js
import { Context } from '@deepseek-ai/cordis'
import { ioredis } from '@ainess/ioredis'
import { createRedisCache } from '@ainess/ioredis/cache'

const app = new Context()
try {
  await app.plugin(ioredis, { port: Number(process.env.REDIS_PORT ?? 6379), keyPrefix: 'demo:' }).await()
  await app.plugin({
    inject: ['ioredis'],
    async apply(ctx) {
      const prices = new Map([['42', 99]])
      const cache = createRedisCache(ctx.ioredis, {
        namespace: 'catalog.price',
        key: (id) => id,
        ttlMs: 60_000,
        load: (id) => prices.get(id),
      })
      await cache.invalidate('42')
      console.log(await cache.read('42'))
      prices.set('42', 129)
      await cache.refresh('42')
      console.log(await cache.get('42'))
      await cache.invalidate('42')
    },
  }).await()
} finally {
  await app.fiber.dispose()
}
```

### 按目录装配缓存

每个缓存模块默认导出 `defineCache(name, options)` 返回的 `CacheDefinition<Name, Params, Value>`。定义名是非空且不含点号的服务名，`namespace` 默认取定义名。`inject` 列出回源依赖的 Cordis 服务，数组的每个位置须为非空服务名。目录定义的回源函数签名是 `load(params, dependencies, signal)`，`dependencies` 从 `inject` 推导。

在示例配置旁边创建 `caches/price.cache.mjs`。在声明了 `"type": "module"` 的包里，也可保存为 `caches/price.cache.js`，并同步修改下方的导入路径。每个缓存定义保存一次。

```js
import { defineCache } from '@ainess/ioredis/cache'

export default defineCache('price', {
  ttlMs: 60_000,
  key: (/** @type {string} */ sku) => sku,
  load: sku => sku === 'demo' ? 42 : undefined,
})
```

启动 Redis 后运行下列脚本，首次回源和命中时均可得到 `42`。

```js
import { defineApp, use } from '@ainess/framework'
import { ioredis } from '@ainess/ioredis'
import { caches } from '@ainess/ioredis/cache'
import price from './caches/price.cache.mjs'

const app = await defineApp({
  services: false,
  plugins: [
    use(ioredis, { host: '127.0.0.1', port: 6379, keyPrefix: 'cache-example:' }),
    use(caches, { directory: new URL('./caches/', import.meta.url) }),
    use({
      inject: ['caches', price.serviceKey],
      async apply(ctx) {
        console.log(await ctx.caches.resolve(price).read('demo'))
      },
    }),
  ],
}).start()
await app.stop()
```

在 Framework 的 `plugins` 中配置 `use(ioredis, options)`、业务查询服务和 `use(caches, { directory })`。如果 Redis 连接来自配置中心，可使用本手册前面的 `ioredisFromConfig()` 入口，缓存目录仍由应用指定。启动时 `caches` 通过 `@ainess/loader` 递归扫描并导入缓存定义，默认读取 `*.cache.js` 和 `*.cache.mjs`。扫描按相对路径排序，包含隐藏目录并跳过目录内的符号链接。`CacheDirectoryOptions.directory` 必须指向已存在的目录，接受工作目录相对路径、绝对路径或文件 URL，`extensions` 可替换默认扩展名列表。用 `new URL('./caches/', import.meta.url)` 可以从配置文件的位置定位编译后的目录。 [可运行的 Framework 目录示例](../../skills/ainess/references/ioredis.md#按目录装配并调用缓存)

目录装配先校验定义和名称冲突，再装配各定义的 `caches.<name>` 服务，并以 `caches` 提供 `CacheRegistry`。用原生 Cordis 安装时，`await app.plugin(caches, options).await()` 等待目录装配。每个缓存独立等待自己的业务依赖。消费插件从目录导入同一个定义，在 `inject` 中声明 `['caches', definition.serviceKey]`，再用 `ctx.caches.resolve(definition)` 取得带类型的句柄。解析未就绪或不属于当前目录装配的定义会抛出错误。调用 `read(params)` 且缓存未命中时，才执行对应的 `load`。在独立的 Cordis 作用域装配多套目录时，将 `caches` 和相应的 `caches.<name>` 服务一起隔离。Redis 键仍由客户端前缀和缓存命名空间等配置决定。

同一 Node.js 运行环境中，`defineCache()` 和 `caches` 插件可来自不同的同版本安装。消费插件传给 `resolve()` 的是已注册的定义对象。

导入或注册定义失败时，启动错误报告来源文件并撤销本批注册。目录卸载或依赖失效时，相应缓存句柄停止接收新操作，向运行中的回源发出取消信号，结束等待中的租约重试，并等待当前操作结束。单独卸载目录时，在用的共享客户端继续按原生策略处理已提交的命令，包括断线时的离线队列。缓存数据由 Redis TTL 回收，连接由 `ioredis` 插件管理。 [模块扫描与导入](../loader/README.md)

启动时通过 `Fiber.update()` 切换缓存目录，旧装配停止等待已开始的原生导入并跳过后续定义。新目录可在旧模块继续求值时完成装配。

## 验证

在仓库根目录运行 `pnpm test`，或运行 `pnpm build` 后执行 `node --test packages/ioredis/test/*.test.js`。真实单节点用例需要支持 Unix socket 的 `redis-server`，集群用例还需要 `redis-cli`，会在本机创建三个主节点。用例覆盖连接生命周期、Cluster 部分节点离线时的退出及健康分片清理、租约竞争和获取命令重发、配额并发、幂等占位超时与结果回放，并验证 `stringNumbers` 回包和 Cluster 客户端前缀。缓存用例验证目录装配、共享回源、缺失结果的 TTL 和租约失效后的迟到写入。 [单节点测试](test/ioredis.test.js) · [集群测试](test/cluster.test.js) · [缓存目录测试](test/cache-directory.test.js)
