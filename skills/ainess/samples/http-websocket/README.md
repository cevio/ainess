# HTTP 和 WebSocket 共用端口

将整个目录复制到应用目录，使用 Node.js `^22.13.0 || >=24.11.0`。两种装配都通过同一个 HTTP 监听器处理 `GET /api/health` 和 `ws://127.0.0.1:3100/ws/echo`。`websocketHttp` 在 `plugins` 中把 WebSocket 接入 HTTP Upgrade，`entries` 中只装配 HTTP 监听器。

示例所需的 Ainess 版本发布后可直接安装。使用尚未发布的版本时，先在 Ainess 技能原安装目录查看 `samples/README.md` 的「使用本地构建版本」，完成归档映射，再回到复制后的目录运行以下命令。 [使用本地构建版本](../README.md#使用本地构建版本)

## 固定参数

```sh
pnpm install
pnpm smoke
pnpm start
```

`pnpm smoke` 启动应用，发出真实 HTTP 请求和 WebSocket 回显，等待应用关闭。`pnpm start` 单独运行应用，使用 `curl http://127.0.0.1:3100/api/health` 可查看 `{"ok":true}`。用 `Ctrl+C` 停止应用后再运行另一个使用同端口的命令。固定参数入口只使用 `package.json` 中的依赖。

## 透明反向代理

安装示例依赖后，在示例目录运行以下命令。`ctx.websocket.proxy` 从 `@ainess/websocket@4.1.0` 开始提供。示例自建回环上游和空闲端口，不依赖配置中心。

```sh
node proxy.mjs
node proxy.mjs --shared
```

[proxy.mjs](proxy.mjs) 默认只用 `@ainess/websocket` 和 `@deepseek-ai/cordis` 启动独立入口。`--shared` 额外使用 `@ainess/http` 和 `@ainess/websocket/http`，同时验证两个入口。示例将 `/relay/a/x%2Fy?k=1&k=2&v=&q=a+b` 去掉 `/relay` 前缀，断言每次握手只选址一次、两条消息均回显且关闭码和原因保持一致。真实应用在 `resolve` 里检查来源并查询可信目标。[接入说明](../../references/websocket.md#透明反向代理)

## 使用配置中心

所需版本已发布时，安装配置中心客户端及运行 Registry 和配置中心的 CLI。

```sh
pnpm add @ainess/config-center-client@^4.0.0 @ainess/cli@^4.0.0
```

使用本地归档时，将路径换成「使用本地构建版本」中生成的归档目录，直接添加这两个文件。传递依赖仍使用该指南配置的映射。

```sh
archive_dir=/absolute/path/to/archives
pnpm add "$archive_dir/ainess-config-center-client-4.0.0.tgz" "$archive_dir/ainess-cli-4.0.0.tgz"
```

在同一目录分别打开两个终端，先启动 Registry，再启动配置中心。

```sh
pnpm exec ainess registry --host 127.0.0.1 --port 9900
```

```sh
pnpm exec ainess config-center --registry-host 127.0.0.1 --registry-port 9900 --host 127.0.0.1 --port 9910 --directory ./configs
```

在第三个终端验证并启动配置中心版本。

```sh
pnpm smoke:config
pnpm start:config
```

`ainess.config-center.mjs` 从 `gateway.config.yaml` 的 `http`、`websocket`、`listener` 三个路径读取设置。本地代码为两个 Loader 提供模块相对目录，YAML 提供各自的 `prefix`。YAML 的 `listener.shutdownTimeoutMs` 是 `30_000` 毫秒，本地传入的 `1_000` 毫秒优先。

运行期间将 YAML 的 `listener.port` 改为 `3101`。新地址绑定并就绪后，HTTP 与 WebSocket 一起切到新地址，旧连接由原监听器排空。可用 `curl http://127.0.0.1:3101/api/health` 验证新地址。WebSocket 客户端需要连接到 `ws://127.0.0.1:3101/ws/echo`。若新地址绑定失败，应用会报告错误，原地址继续工作。停止时先退出应用，再退出配置中心和 Registry。

## 路由文件

| 文件 | 用途 |
| --- | --- |
| `controllers/health.controller.mjs` | 默认导出同步 Controller 工厂。HTTP Loader 将文件名映射为 `/health`，并加上 `/api` 前缀。返回的 `method` 与 `middlewares` 定义实际处理逻辑。 |
| `ws/echo.ws.mjs` | 默认导出同步 WebSocket 端点工厂。WebSocket Loader 将文件名映射为 `/echo`，并加上 `/ws` 前缀。`onMessage` 向当前连接发回收到的消息。 |

两个配置使用相同的路由文件。程序化用法见 [`smoke.mjs`](smoke.mjs)，用 `await app.start()` 等待依赖和监听器就绪，用 `await running.stop()` 等待排空及插件清理。
