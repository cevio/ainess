# @ainess/config-center-shared

维护配置中心两端共用的 `config.watch` RPC 协议。运行时依赖 `@ainess/rpc`。主入口接收请求、值、路径或 RPC 字节，可在发送请求或接收帧时直接调用。配置目录和 YAML 由 Server 加载，连接地址和订阅生命周期由 Client 管理。 [配置文件和推送](../config-center-server/README.md#文件与推送) · [客户端订阅](../config-center-client/README.md#在服务中声明订阅)

## 公开接口

| 主入口导出 | 参数、返回值及错误 |
| --- | --- |
| `configWatchMethod`、`configCenterServiceId`、`configMessageLimit` | RPC 方法名 `config.watch`、Registry 服务标识 `config-center` 和 8 MiB 消息上限。 |
| `prepareConfigWatchRequest(request)` | 返回 `PreparedConfigWatchRequest`，包含规范化的 `subscriptions` 和单帧 `bytes`，供本地投影和发送。订阅及每组路径均须非空。每条路径接受 1 至 64 个字符串段。重复的命名空间和路径合并，保留首次出现顺序。非法订阅抛出 `TypeError`，请求超过 RPC 帧预算时抛出 `RESOURCE_EXHAUSTED`。 |
| `encodeConfigWatchRequest(request)`、`decodeConfigWatchRequest(bytes)` | 将 `ConfigWatchRequest` 编为 `Uint8Array`，或从一个 RPC 请求的字节读回规范化的请求。编码沿用 `prepareConfigWatchRequest()` 的检查。接收端以 `INVALID_ARGUMENT` 报告无法解码或非法的请求，原因为 `cause`。 |
| `encodeConfigMessage(message)` | 将快照、增量或心跳写成带四字节大端长度的 UTF-8 JSON 字节。消息体超过 8 MiB 抛出 `RESOURCE_EXHAUSTED`。 |
| `configMessageFrames(bytes)`、`decodeConfigMessages(frames)` | 前者按 RPC 帧上限切分单条消息的字节，返回 `Iterable<Uint8Array>`，各帧共享输入字节。后者消费 `AsyncIterable<Uint8Array>` 并按序产出 `ConfigMessage`。消息首帧须包含完整的四字节长度头，下一条消息从新帧开始。无效长度、消息结构或截断以 `TypeError` 报告，JSON 语法错误以 `SyntaxError` 报告。 |
| `parseConfigNamespace(value)` | 校验命名空间字符串。空值、前后空白、`.`、`..`、路径分隔符或控制字符抛出 `TypeError`。 |
| `parseConfigDocument(value)` | 校验普通映射及其中可序列化的有限数字、字符串、布尔值、空值、数组和映射，递归冻结通过检查的容器并返回 `ConfigDocument`。无效结构或超出深度 64、节点数 200,000 的文档抛出 `TypeError`。 |
| `configPathKey(path)`、`isConfigPathPrefix(prefix, path)` | 返回路径的 JSON 字符串键，或逐段判断指定前缀是否匹配。 |
| `readConfigPath(value, path)`、`readConfigValue(snapshot, namespace, path)` | 前者读取值的自有属性，数组段使用从零开始的十进制索引。后者还允许从快照中已订阅的父路径下读取子项。缺失返回 `undefined`，配置空值保留为 `null`。 |

### 协议数据类型

| 类型 | 字段含义 |
| --- | --- |
| `ConfigPath` | 由字符串段组成的只读路径。映射按原键取值，数组索引使用 `0` 或无前导零的十进制正整数。 |
| `ConfigValue`、`ConfigDocument` | 可通过 JSON 传输的标量、只读数组或字符串键映射。`ConfigDocument` 指映射本身，文档根节点使用该类型。 |
| `ConfigSubscription`、`ConfigWatchRequest` | 单组订阅包含 `namespace` 和 `paths`，Watch 请求用 `subscriptions` 携带一组或多组订阅。 |
| `PreparedConfigWatchRequest` | 在规范化的 Watch 请求上增加 `bytes`，可直接发送。 |
| `ConfigVersion` | `epoch` 标识服务端本次运行，`revision` 为从零开始的安全整数修订号。同一流只接收命中路径的修订，修订号可以跳跃。 |
| `ConfigEntry`、`ConfigNamespace` | 一项为 `{ path, value }`。命名空间投影为 `{ namespace, values }`，`values` 包含订阅路径上存在的项。 |
| `ConfigSnapshot` | 首份投影包含 `type: 'snapshot'`、版本字段和各命名空间的 `configs`。 |
| `ConfigDelta`、`ConfigChange` | 增量包含 `type: 'delta'`、版本字段、受影响的 `namespace` 及 `changes`。`op: 'set'` 提供路径和新 `value`，`op: 'delete'` 只提供被删除的路径。 |
| `ConfigMessage` | 快照、增量或 `{ type: 'heartbeat' }`。心跳用于识别活跃的流，应用配置保持当前版本。 |

```js
import { decodeConfigWatchRequest, prepareConfigWatchRequest } from '@ainess/config-center-shared'

const request = { subscriptions: [{ namespace: 'billing', paths: [['rpc', 'port']] }] }
const prepared = prepareConfigWatchRequest(request)
console.log(prepared.subscriptions)
console.log(decodeConfigWatchRequest(prepared.bytes))
```

流编解码由消费方驱动。编帧时按只读处理 `encodeConfigMessage()` 返回的字节。流结束后由持有连接或订阅的消费方决定关闭或重连。`@ainess/config-center-client/protocol` 也公开同一套协议导出。

在工作区运行 `pnpm --filter @ainess/config-center-shared... run build` 或根目录 `pnpm test`。后者验证分帧、投影和真实 TCP 订阅。
