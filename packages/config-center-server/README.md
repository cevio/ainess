# @ainess/config-center-server

运行一个向 Registry 登记为 `config-center` 的只读 TCP 配置服务。管理方编辑 YAML，Server 读取有效配置并向内部订阅流推送选中的变量。 [Client 接入](../config-center-client/README.md)

本包主入口提供程序化启动，命令来自 `@ainess/cli`。Server 用宿主在代码或命令中指定的监听地址、Registry 地址和文件目录启动。部署这些启动参数时应使用宿主配置。经 Watch 共享的业务配置来自下文的 YAML 文件。

## 启动

安装 `@ainess/cli` 后，在不同终端启动 Registry 和配置中心。省略 `--directory` 时读取运行用户的 `~/.registry/configs`。

```sh
pnpm exec ainess registry --port 9900
pnpm exec ainess config-center --registry-port 9900 --directory ./configs
```

启动成功后，命令打印监听地址。完整示例包含 Registry、配置中心、Micro 提供者和验证调用。 [配置中心命令](../cli/README.md#启动配置中心) · [完整示例](../../skills/ainess/samples/config-center/README.md)

### 为直连客户端固定地址

上面的命令让 Registry 记录 Server 实际绑定的地址和端口，适合由客户端发现服务。客户端显式填写 `address` 时，先启动上面的 Registry，再用以下命令把 Server 固定在直连示例使用的 `127.0.0.1:9910`。把示例 YAML 保存到 `./configs`。

```sh
pnpm exec ainess config-center --registry-port 9900 --host 127.0.0.1 --port 9910 --directory ./configs
```

### 程序化启动

也可以由 Node.js 宿主直接管理 Server。`listen()` 在目录初次加载、TCP 绑定和 Registry 登记完成后返回。

```ts
import { ConfigCenterServer } from '@ainess/config-center-server'

const server = await ConfigCenterServer.listen({
  registry: { host: '127.0.0.1', port: 9900 },
  directory: './configs',
})
const stopping = new Promise<void>(resolve => {
  process.once('SIGINT', () => resolve())
})
try {
  console.log(server.address)
  await stopping
} finally {
  await server.close()
}
```

## 公开接口

主入口提供 `ConfigCenterServer` 和 `ConfigCenterServerOptions`。`ConfigCenterServer.listen(options)` 返回 `Promise<ConfigCenterServer>`。

| 选项 | 契约 |
| --- | --- |
| `registry` | 必填的 Registry 拨号地址 `{ host, port }`。`host` 为非空白主机名或 IP，`port` 为 1 至 65535 的整数。Server 使用该连接登记并恢复 `config-center`。 |
| `host` | 监听主机。省略时先读取 `MICRO_HOST`，为空时由 Micro 自动选择本机 IPv4。 |
| `port` | 监听端口。省略或传入 `0` 时由系统分配。 |
| `directory` | YAML 目录，省略时使用 `~/.registry/configs`。相对路径基于调用时的工作目录，无效路径参数在连接 Registry 前以 `TypeError` 拒绝。 |
| `debounceMs` | 文件事件合并和删除确认的时间，默认 `75` 毫秒。 |
| `rescanIntervalMs` | 全目录对账间隔，默认 `5000` 毫秒。 |
| `heartbeatMs` | 空闲 Watch 流的心跳间隔，默认 `10000` 毫秒。 |
| `signal` | 取消启动，包括 Registry 拨号、初始读取、绑定和等待登记确认。拨号期间以保留信号原因的 `CANCELLED` 拒绝，后续阶段以信号原因为取消结果。取消时关闭 Server 拥有的 Registry 连接并移除已确认的登记。同时发生的独立启动错误原样传播。启动成功后由调用方使用 `close()` 停止服务。 |
| `onError` | 可选的 `(error: Error) => void`。首轮或运行期加载文件失败、目录监听或后台对账失败时调用。文件错误的消息包含命名空间，原始错误可从 `cause` 读取。回调失败后，目录监听和对账继续运行。 |

时间值接受 1 至 2147483647 的整数。无效的 `debounceMs`、`rescanIntervalMs` 或 `heartbeatMs` 在拨号前以 `RangeError` 拒绝。`server.address` 返回实际绑定的 `RpcAddress`，`server.close()` 撤销登记、关闭监听和订阅连接，清理文件监听、定时器及 Registry 控制连接。重复调用共享同一个关闭任务。 [Micro 监听选址与清理](../micro/README.md#启动业务监听器)

## 文件与推送

在启动指定的 `./configs` 目录保存 `billing.config.yaml`。客户端订阅 `{ namespace: 'billing', paths: [['rpc', 'port'], ['limits', 'qps']] }` 时，可分别读取 `4100` 与 `100`。编辑文件后，运行中的客户端会收到命中路径的变更。 [声明订阅](../config-center-client/README.md#在服务中声明订阅)

```yaml
rpc:
  port: 4100
limits:
  qps: 100
```

- Server 先读取配置目录的直接子项，再监听同一目录。文件名须匹配 `<namespace>.config.yaml`，嵌套目录中的文件不参与扫描。每个匹配的文件提供一个 UTF-8 YAML 映射，单文件限 1 MiB，键须为字符串，值使用 JSON 兼容的标量、数组和映射。命名空间使用完整的文件名前缀并区分大小写，仅改变大小写也会删除旧命名空间并添加新命名空间。指定目录不存在时由 Server 创建。 [命名空间、路径及值约束](../config-center-shared/README.md#公开接口)
- 在同一目录写好临时文件，再原子重命名为目标文件。Server 对目录事件做合并与重读，定期按文件元数据对账。读取或解析失败时保留最近的有效文件快照，确认文件被删除后提交删除。无已提交快照的文件在首份投影中提供空值列表。
- `config.watch` 接受多个命名空间的路径订阅。连接后先发送当前快照，再发送逐文件的 `delta`。订阅 `['a', 'b']` 时，子字段变化会发送完整的 `a.b`。删除使用 `delete`，显式空值通过 `set` 携带 `null`。
- 每次实际配置变更产生一个全局修订号。每条流收到自己的路径投影，修订号可以跳跃。同一修订内顺序和内容相同的增量只编码一次，每条流独立计算队列积压。如果下一条消息会使积压超过 64 条或 `8 MiB + 4` 字节，Server 关闭该流所在的连接，Client 重新发现并取得新快照。单条增量超过协议上限也会关闭受影响的流。其他编码失败由目录观察器报告并保留上一份生效修订。未提交的文件更新或删除会在下一次对账时重新读取。心跳只在流空闲时发送。
- 配置读取的访问控制由部署网络管理。能连接监听端口的客户端可请求任意已载入的命名空间。Registry 连接影响实际可选的 IPv4 路由，Docker 内部服务可使用同一可达容器网络。端口发布和跨网络回连需要部署层提供可达地址。 [Docker 桥接网络](https://docs.docker.com/engine/network/drivers/bridge/)

Server 使用 `@ainess/micro` 和 `@ainess/registry-client` 负责监听与登记，通过 `@ainess/rpc` 提供流。帧和消息类型由 `@ainess/config-center-shared` 维护。YAML 解析和差异计算分别用 `yaml` 与 `fast-json-patch`。 [YAML 配置选项](https://eemeli.org/yaml/#options) · [差异计算](https://github.com/Starcounter-Jack/JSON-Patch#jsonpatchcomparedocument1-document2-invertible)

## 验证

从仓库根目录运行 `pnpm test`。真实 TCP 用例覆盖多文件快照、精确推送、父路径和文件删除、无效保存恢复、断线重选新端口以及 Micro 在快照就绪前等待启动。
