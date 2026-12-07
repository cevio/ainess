# Redis 目录缓存

将本目录复制到独立项目，使用 Node.js `^22.13.0 || >=24.11.0`。依赖版本尚未发布时，先按技能安装目录的 `samples/README.md` 安装本地构建归档。 [使用本地构建版本](../README.md#使用本地构建版本)

示例默认连接 `127.0.0.1:6379` 的 Redis，使用其他端口时设置 `REDIS_PORT`。如果已安装 Redis，可在一个终端启动临时实例。

```sh
redis-server --bind 127.0.0.1 --port 6379 --save '' --appendonly no
```

在另一个终端进入示例目录，安装依赖并运行。

```sh
pnpm install
pnpm check
```

预期输出 `42 (1 source read)`。每次运行使用新的商品 ID，连续读取同一个 ID 两次，验证第二次从 Redis 命中。

`caches/price.cache.mjs` 默认导出缓存定义，回源时注入 `priceRepository`。`check.mjs` 在 `plugins` 中装配 Redis、示例数据源和缓存目录，在 `entries` 中等待缓存就绪并读取。结束前使这次示例条目失效，再释放 Redis 连接。若使用上面的命令启动了临时 Redis，验证后在它的终端按 `Ctrl+C` 停止。
