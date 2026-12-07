# @ainess/app-start

`ainess-start` 运行 Ainess 应用的配置文件。它依赖 Commander，需要 Node.js 22.12.0 或更高版本。应用自行安装 `@ainess/framework`、`@deepseek-ai/cordis` 和配置使用的插件，并遵循所用插件的 Node.js 要求。启动注册中心或配置中心的命令由 [@ainess/cli](../cli/README.md) 提供，完整 CLI 的 `ainess start` 使用同一份启动逻辑。

## 启动应用

先把示例保存为应用目录的 `ainess.config.mjs`，并安装示例依赖。下列命令启动 HTTP 服务。访问 `http://127.0.0.1:3000/health` 得到 `{"ok":true}`，按 `Ctrl+C` 可停止并等待资源清理。 [应用配置示例](../framework/README.md#快速开始)

```sh
pnpm add @ainess/app-start @ainess/framework @deepseek-ai/cordis @ainess/http
pnpm exec ainess-start --help
pnpm exec ainess-start
```

可用 `pnpm exec -- ainess-start --config-file ./dist/ainess.config.js --env-file .env` 指定文件。两个相对路径均从工作目录解析。配置默认读取 `ainess.config.mjs` 并以 ESM 加载。指定环境文件时先调用 `process.loadEnvFile()`，再导入配置。进程中已有的环境变量优先。

固定参数和配置中心应用使用同一条启动命令。固定参数写在应用装配代码中。使用配置中心时，在应用的 `plugins` 数组内挂载配置中心客户端和消费配置的插件。Cordis 根据注入关系等待配置中心就绪。命令选项决定启动文件与环境文件的位置。 [Framework 配置](../framework/README.md#插件与入口的启动顺序) · [配置中心接入](../config-center-client/README.md)

### 配置文件怎么写

命令只导入指定的 ESM 模块。常见写法是默认导出 `defineApp({ plugins: [...], entries: [...] })`，也可以默认导出实现 `start({ signal })` 的应用定义。返回的运行实例须提供异步 `stop()`，由命令在停止时调用。应用的服务、Controller 等目录由 Framework 或相应的插件扫描，文件后缀和导出规则见各自手册。 [应用配置与生命周期](../framework/README.md)

命令读取 `start` 后以应用定义作为接收者调用，等待 `start({ signal })` 完成。Framework 应用用 `startupTimeoutMs` 设置启动期限。`SIGINT` 和 `SIGTERM` 取消启动等待，或在就绪后触发 `stop()`。已就绪应用在事件循环空闲时也会进入停止流程。命令保持进程存活直到 `stop()` 完成，包括等待已调用 `unref()` 的定时器。退出前刷新标准输出和标准错误，成功时沿用应用的 `process.exitCode`（默认为 `0`），配置、启动或清理失败时报告错误并以非零状态退出。 [应用生命周期](../framework/README.md#就绪失败与停止)

启动信号导致的启动取消按正常退出处理。`stop()` 拒绝会报告清理失败，即使拒绝的原因与启动信号的原因相同。

## 命令入口和装配

- `ainess-start` 通过 `bin` 发布。需要在另一个脚本中启动子进程时，可以用 `fileURLToPath(import.meta.resolve('@ainess/app-start/bin'))` 找到可交给 Node 执行的文件。

从 `@ainess/app-start/command` 导入下列函数，用于封装自己的 Commander 可执行入口。

| 接口 | 参数、返回值与调用时机 |
| --- | --- |
| `createProcessCommand(name)` | `name` 是命令名。返回已经设置退出处理的 Commander `Command`。在注册子命令前调用，以便子命令继承。 |
| `configureStartCommand(command)` | 向传入的 `Command` 注册启动选项和动作，返回 `void`。应用启动命令或 `start` 子命令完成创建后调用。 |
| `requireOptionValue(command, option)` | 注册 Commander `Option`，并在调用者传入该选项却漏写值时报告参数错误。返回同一个 `Command`，可继续链式注册。是否必须传入这个选项由命令的其他规则决定。 |
| `runCommand(program)` | 接收完成注册的顶层 `Command`。解析进程参数、等待动作、刷新输出并退出，返回类型为 `Promise<never>`。业务错误写入标准错误。只在可执行入口末尾调用。 |
| `watchShutdown(reason?)` | 在开始启动前安装本进程的 `SIGINT` 和 `SIGTERM` 监听。可选 `reason` 是默认信号原因。返回 `{ signal, shutdown, abort, dispose }`。 |

`signal` 交给启动操作，`shutdown` 是收到信号或调用 `abort(cause?)` 后完成的 `Promise<void>`。`abort()` 省略 `cause` 时使用 `reason`，两者都未传时取原生 AbortController 的默认原因。应用等待资源清理，最后调用 `dispose()` 移除进程监听。

把以下代码保存为 `start.mjs`，在应用根目录执行 `node start.mjs --help`，或执行 `node start.mjs` 启动上面的应用。

```js
import { configureStartCommand, createProcessCommand, runCommand } from '@ainess/app-start/command'

const command = createProcessCommand('start')
configureStartCommand(command)
await runCommand(command)
```

## 验证

构建工作区后，执行 `node --test packages/cli/test/cli.test.js` 验证共用的配置、参数、启动失败和停机逻辑。执行 `pnpm --filter @ainess/create test:packed` 验证打包命令能够在独立项目的生产依赖安装中服务请求并退出。
