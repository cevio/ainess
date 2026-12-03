# @ainess/config-center-shared

维护配置中心两端共用的 `config.watch` RPC 协议。运行时依赖 `@ainess/rpc`。配置发现、订阅生命周期和文件读取由消费包管理。

- `configWatchMethod`、`configCenterServiceId` 和 `configMessageLimit` 定义方法、服务标识和 8 MiB 消息上限。
- `prepareConfigWatchRequest(request)` 返回 `PreparedConfigWatchRequest`，包括已校验、合并重复项的 `subscriptions` 和对应的单帧 `bytes`。调用方可分别用于本地投影和发送，按只读使用这两项。非法订阅抛出 `TypeError`，请求超过 RPC 帧预算时抛出 `RpcError('RESOURCE_EXHAUSTED')`。
- `encodeConfigWatchRequest(request)` 和 `decodeConfigWatchRequest(bytes)` 编解码单帧请求，在各自边界校验并合并重复的命名空间及路径。
- `encodeConfigMessage(message)` 写入带长度前缀的消息，`configMessageFrames(bytes)` 按 RPC 帧上限切分，`decodeConfigMessages(frames)` 还原并校验快照、增量与心跳。超限、格式错误和截断拒绝当前操作。
- `parseConfigNamespace()`、`parseConfigDocument()`、`configPathKey()`、`isConfigPathPrefix()`、`readConfigPath()`、`readConfigValue()` 提供两端共用的命名空间、路径与值规则。主入口也导出对应的 `Config*` 类型。

```js
import { decodeConfigWatchRequest, prepareConfigWatchRequest } from '@ainess/config-center-shared'

const request = { subscriptions: [{ namespace: 'billing', paths: [['rpc', 'port']] }] }
const prepared = prepareConfigWatchRequest(request)
console.log(prepared.subscriptions)
console.log(decodeConfigWatchRequest(prepared.bytes))
```

在工作区运行 `pnpm --filter @ainess/config-center-shared... run build` 或根目录 `pnpm test`。后者验证分帧、投影和真实 TCP 订阅。客户端旧 `/protocol` 子路径公开同一套导出。
