# Micro 与配置中心

目录服务用 `subscribeConfig()` 等待首份配置。Micro 将业务监听器登记为 `billing`，RPC 方法读取最新有效的限流值。

将本目录复制到空项目。使用 Node.js 22.13 或以上的 22.x，或 24.11 及以上版本。依赖版本已经发布时，在复制后的目录运行 `pnpm install`。版本尚未发布时，先按技能安装目录的 `samples/README.md` 安装本地构建归档。 [使用本地构建版本](../README.md#使用本地构建版本)

在三个终端中按顺序运行以下命令。等每个基础服务打印监听地址后，再运行下一条。

```sh
pnpm exec ainess registry --port 9900
pnpm exec ainess config-center --registry-port 9900 --host 127.0.0.1 --directory ./configs
pnpm start
```

业务应用就绪后，在另一终端运行 `pnpm check`，应输出 `120`。将 `configs/shared.config.yaml` 的 `limits.qps` 改为 `240`，等配置推送后再次执行，应输出 `240`。将其改为 `0`，应用在标准错误报告校验失败，调用继续返回 `240`。验证结束后依次按 `Ctrl+C` 关闭业务应用、配置中心和 Registry。

| 文件 | 职责 |
| --- | --- |
| `ainess.config.mjs` | 装配 Micro 与配置中心客户端，等 `billingSettings` 就绪后启动业务监听。 |
| `src/services/billing-settings.service.mjs` | 由 Framework 默认扫描，订阅并校验 YAML。启动时读取一次 `billing.rpc.port`。值为 `0` 时由系统分配端口，改端口后重启业务应用。 |
| `rpc/qps.rpc.mjs` | 由 Micro 扫描，在 RPC 请求中读取当前有效的 `shared.limits.qps`。 |
| `check.mjs` | 按服务名调用 `billing.qps`，查询结束后释放客户端。 |
