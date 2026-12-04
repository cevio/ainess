# @ainess/ioredis

宿主提供兼容的 ioredis 版本。用 `use(ioredis, options)` 安装，消费者声明 `inject: ['ioredis']` 并复用 `ctx.ioredis`。单节点或 Sentinel 直接传 `RedisOptions`。Cluster 使用 `{ startupNodes, clusterOptions }`，节点认证和 TLS 配置放入 `clusterOptions.redisOptions`。集群多键命令所用的键应在同一槽位。首次连接失败通过启动任务报告，保留客户端提供的具体握手错误。运行期按原生 ioredis 策略重连。卸载或替换仍在启动的提供者及上层插件时，提供者中断旧握手并关闭连接。 [ioredis 手册](https://github.com/cevio/ainess/blob/main/packages/ioredis/README.md)

启动同期卸载时，卸载前已收到的握手错误交给 Cordis 日志。

## 执行 Redis 命令

宿主安装 `@ainess/ioredis`、`@deepseek-ai/cordis` 和 ioredis。启动监听在 `127.0.0.1:6379` 的 Redis，将以下内容保存为 `redis.mjs`。运行 `node redis.mjs` 应输出 `PONG`。

```js
import { ioredis } from '@ainess/ioredis'
import { Context } from '@deepseek-ai/cordis'

const ctx = new Context()
try {
  await ctx.plugin(ioredis, { host: '127.0.0.1', port: 6379 }).await()
  await ctx.plugin({
    inject: ['ioredis'],
    async apply(ctx) {
      console.log(await ctx.ioredis.ping())
    },
  }).await()
} finally {
  await ctx.fiber.dispose()
}
```

## 加入 Redis

宿主提供 `@ainess/ioredis` 和 ioredis。从 `@ainess/ioredis` 导入 `ioredis`，在 `plugins` 中装配以下安装项之一。业务插件声明 `inject: ['ioredis']`，Model 方法也可以把该键加入自己的 `inject`。使用已有连接执行 `ping()` 等原生命令。

```js
import { use } from '@ainess/framework'
import { ioredis } from '@ainess/ioredis'

const redis = use(ioredis, { host: '127.0.0.1', port: 6379 })
const redisCluster = use(ioredis, {
  startupNodes: [{ host: '127.0.0.1', port: 7000 }],
  clusterOptions: { scaleReads: 'master' },
})
```

用 Sentinel 时传原生 `sentinels` 与 `name`。首次发现遍历配置的节点，节点均不可达时启动失败。就绪后恢复原生 Sentinel 重试。Cluster 的节点级选项放到 `clusterOptions.redisOptions`，多键操作先确认槽位约束。工作区的 TypeORM 1.1.3 与 ioredis 同用时选择 ioredis 5.11.1 起的 5.x。对每个已配置的服务复用一个托管提供者。提供者或应用退出时，就绪的连接供依赖方先清理，离线连接的排队命令及重连提前结束。Cluster 部分节点失联时，健康分片仍可执行清理命令。Cluster 已结束时，清理命令直接失败。

ioredis 5.11.1 的 Cluster 启用 `stringNumbers` 时可能漏载槽位，同时开启 `enableAutoPipelining` 会导致访问缺失槽位的命令报错。 [客户端选项兼容说明](https://github.com/cevio/ainess/blob/main/packages/ioredis/README.md#租约锁限流和幂等)

TypeScript 应用使用 ioredis 6.1.0 且配置了 pnpm `hoist: false` 时，在宿主运行 `pnpm add -D @types/redis-errors`，供 ioredis 的公开错误声明解析。 [框架插件装配](framework.md) · [TypeORM 数据源](typeorm.md)

## 在消费插件中使用锁、限流和幂等

三个能力共用宿主创建的客户端。单节点或 Sentinel 使用 `keyPrefix`，Cluster 使用 `clusterOptions.keyPrefix`。键形如 `<keyPrefix>lock:…`、`<keyPrefix>rate-limit:…` 或 `<keyPrefix>idempotency:…`。启动本机 Redis 后，将示例保存为 `redis-operations.mjs`，运行 `node redis-operations.mjs` 应输出 `42`。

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
      const lock = createRedisLock(ctx.ioredis, 'orders:42', { ttlMs: 5_000, fencing: true })
      const limiter = createRedisRateLimiter(ctx.ioredis, { name: 'orders', limit: 10, windowMs: 60_000 })
      const idempotency = createRedisIdempotency(ctx.ioredis, { namespace: 'orders' })
      if (!(await limiter.consume('tenant:example')).allowed) return
      const result = await idempotency.execute({ key: '42', payload: { quantity: 1 } }, () =>
        lock.withLock(({ signal, fencingToken }) => {
          signal.throwIfAborted()
          return { orderId: '42', fencingToken }
        }),
      )
      console.log(result.orderId)
    },
  }).await()
} finally {
  await app.fiber.dispose()
}
```

`tryAcquire()` 返回租约或 `undefined`，手动持有者在 `finally` 释放。续期确认耗时达到租约 TTL 时，`renew()` 返回 `false`。`withLock()` 只针对租约竞争重试，命令失败原因可从 `LockAcquisitionError.cause` 读取，`attempts` 是实际获取次数。已确认的租约到期且续期结果未到时触发丢锁信号。限流支持固定窗口、精确滑窗和令牌桶，传入 `dryRun: true` 读取配额，`resetAt` 按调用进程的时钟换算。令牌桶在 Redis 时钟回拨后沿用原补充时间，已有状态损坏时保留数据并抛出错误。幂等按键和请求指纹回放成功结果，执行中冲突可以配置拒绝或等待，自定义编码器需返回能无损编码为 UTF-8 的字符串。根 Fiber 关闭 Redis 连接。 [公开接口与错误](https://github.com/cevio/ainess/blob/main/packages/ioredis/README.md#租约锁限流和幂等)

## 按目录装配并调用缓存

应用安装 `@ainess/framework`、`@ainess/ioredis`、`@deepseek-ai/cordis` 和兼容版本的 ioredis。将以下三个文件放在应用目录。Framework 启动时，`caches` 插件用 `@ainess/loader` 扫描并导入 `*.cache.js` 和 `*.cache.mjs` 定义。消费插件在缓存服务就绪后调用 `read`，未命中时才执行该定义的 `load`。

### 缓存定义

保存为 `caches/catalog-product.cache.mjs`。示例的 `catalogRepository` 由应用提供，作为商品查询接口注入。定义名产生服务键 `caches.catalogProduct`，也作为默认 Redis 命名空间。

```js
import { defineCache } from '@ainess/ioredis/cache'

export default defineCache('catalogProduct', {
  inject: ['catalogRepository'],
  key: (id) => id,
  ttlMs: 60_000,
  negativeTtlMs: 5_000,
  load(id, { catalogRepository }, signal) {
    signal.throwIfAborted()
    return catalogRepository.find(id)
  },
})
```

### Framework 应用配置

在应用根目录保存 `ainess.config.mjs`。目录 URL 相对本文件解析。入口插件注入缓存定义对应的服务，并用同一个模块的默认导出取得句柄。

```js
import { defineApp, use } from '@ainess/framework'
import { ioredis } from '@ainess/ioredis'
import { caches } from '@ainess/ioredis/cache'
import productCache from './caches/catalog-product.cache.mjs'

export default defineApp({
  plugins: {
    redis: use(ioredis, { port: Number(process.env.REDIS_PORT ?? 6379), keyPrefix: 'demo:' }),
    catalog: use({
      apply(ctx) {
        const products = new Map([['42', { id: '42', name: 'keyboard' }]])
        ctx.provide('catalogRepository', { find: (id) => products.get(id) })
      },
    }),
    caches: use(caches, { directory: new URL('./caches/', import.meta.url) }),
  },
  entries: {
    readProduct: use({
      inject: ['caches', productCache.serviceKey],
      async apply(ctx) {
        const products = ctx.caches.resolve(productCache)
        await products.invalidate('42')
        console.log((await products.read('42'))?.name)
        await products.invalidate('42')
      },
    }),
  },
})
```

### 启动与清理

在应用根目录保存 `run-cache.mjs`。启动本机 Redis 后运行 `node run-cache.mjs`，应输出 `keyboard`。使用其他端口时设置 `REDIS_PORT`。

```js
import app from './ainess.config.mjs'

const running = await app.start()
await running.stop()
```

TypeScript 应用将业务服务类型合并进 Cordis 的 `Context`。目录装配先校验定义再注册，出现错误时启动失败并回滚。各条目独立等待自己的依赖，消费插件用定义的 `serviceKey` 等待该条目就绪。条目失活时拒绝新操作，向回源发出取消信号，并等待已接收的操作结束。

同一 Node.js 运行环境中，可从不同的同版本安装加载 `defineCache()` 和 `caches`。调用 `resolve()` 时传入该目录装配实际注册的定义对象。

启动中用 `Fiber.update()` 切换缓存目录时，旧模块可以继续求值，新目录独立完成装配。旧装配跳过后续定义。

日常读缓存用 `read`，只查看现有缓存用 `get`。数据源提交新值后，可用 `refresh` 主动回源或用 `invalidate` 删除条目。冷读先取租约再复查主节点，仍然缺失才回源。刷新和失效共用该租约，原子校验持有者后更新 Redis。等待当前回源时受租约的重试次数限制。丢锁信号传给回源函数，旧持有者的迟到写入由 Redis 拒绝。

在已有插件中创建单个句柄时，可直接使用 `createRedisCache(ctx.ioredis, options)`，回源签名为 `load(params, signal)`。缓存和幂等在创建时读取 codec 方法，并保留原对象作为 `this`。命名空间、TTL、编解码与租约选项见包手册。 [缓存工厂及选项](https://github.com/cevio/ainess/blob/main/packages/ioredis/README.md#redis-缓存) · [Framework 装配](framework.md)
