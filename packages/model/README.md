# @ainess/model

把领域方法注册为可注入的 Cordis 服务。入口负责解析和校验外部数据，Model 实现业务策略，方法自己的 `inject` 决定它何时可用。宿主依赖 `@ainess/model` 和工作区所用的 `@deepseek-ai/cordis`，输入契约使用 Standard Schema。使用应用已有的 Schema 库即可。 [Standard Schema](https://standardschema.dev/)

Model 方法以代码声明。装配可直接传入目录选项，也可读取本地 `ainess.models.json` 共用构建及运行时路径。应用的配置中心订阅可由独立服务提供，Model 在 `inject` 中声明所需服务。 [配置中心服务示例](../config-center-client/README.md#在服务中声明订阅)

## 快速开始

下面用一个 Model 演示输入解析、调用者类型和资源清理。应用使用 ESM（`package.json` 中的 `"type": "module"`），为 TypeScript 示例安装 `typescript`、`@types/node` 和 `@standard-schema/spec`。在 `tsconfig.json` 中采用 `NodeNext` 和严格模式，设置 `types` 为 `['node']`、`rootDir` 为 `src`、`outDir` 为 `dist`，把 `src` 纳入 `include`。

将领域定义留在 `src/models/greetings.model.ts`。这个独立示例内联了一个把输入修剪成字符串的 Schema。

```ts
import { defineModel, defineModelOperation, type ModelCall } from '@ainess/model'
import type { StandardSchemaV1 } from '@standard-schema/spec'

const nameSchema: StandardSchemaV1<unknown, string> = {
  '~standard': {
    version: 1,
    vendor: 'example',
    validate(value) {
      if (typeof value === 'string' && value.trim()) return { value: value.trim() }
      return { issues: [{ message: 'Expected a non-empty name' }] }
    },
  },
}

export default defineModel('greetings', {
  hello: defineModelOperation({
    schema: nameSchema,
    execute(name, { caller }: ModelCall<{ salutation: string }>) {
      return `${caller.salutation}, ${name}!`
    },
  }),
})
```

将下面内容保存为 `src/app.ts`。运行 `pnpm exec tsc -p tsconfig.json` 后执行 `node dist/app.js`，应输出 `Hello, Ada!`。

```ts
import { models, type InferModel } from '@ainess/model'
import { Context } from '@deepseek-ai/cordis'
import greetings from './models/greetings.model.js'

declare module '@ainess/model' {
  interface ModelTypes {
    greetings: InferModel<typeof greetings>
  }
}

const app = new Context()
try {
  await app.plugin(models).await()
  await app.plugin({
    inject: ['models'],
    async apply(ctx) {
      const registration = ctx.models.register(greetings)
      await registration.fiber.await()
    },
  }).await()

  await app.plugin({
    inject: ['models', 'models.greetings', 'models.greetings.hello'],
    async apply(ctx) {
      const hello = ctx.models.greetings.hello
      const parsed = await hello.inputSchema['~standard'].validate(' Ada ')
      if (parsed.issues) throw new TypeError('Invalid greeting input')
      console.log(await hello(parsed.value, { caller: { salutation: 'Hello' } }))
    },
  }).await()
} finally {
  await app.fiber.dispose()
}
```

## 定义和调用

| `@ainess/model` 接口 | 契约 |
| --- | --- |
| `models` | Cordis 插件，提供 `ctx.models`。可传入 `ModelLoaderOptions` 装配目录，省略时可手动注册。消费注册器的插件声明 `inject: ['models']`。 |
| `defineModel(name, methods)` | 返回只读 `ModelDefinition`，包含领域 `name` 和 `methods`。方法必须是自有字符串键，值由 `defineModelOperation()` 创建。领域和方法名必须非空，避开点号和保留服务名。 |
| `defineModelOperation({ schema, inject?, execute })` | 返回供 `defineModel()` 使用的 `ModelOperationDefinition<T>`，`T` 是就绪后的方法类型。`schema` 提供 Standard Schema，`inject` 接受非空服务名字符串组成的数组，默认 `[]`。`execute` 在每次业务调用时执行，可同步返回值或异步完成。定义时检查三者的形态，非法定义抛出 `TypeError`。 |
| `ModelTypes` 和 `InferModel<typeof definition>` | 扩展 Model 命名空间的类型。少量显式注册可手动扩展，目录装配可由类型生成钩子集中维护。 |
| `ModelRegistry` 与 `ModelRegistration<Name>` | 注入 `models` 后可调用 `ctx.models.register(definition)`，接收与 `ModelTypes` 对应的定义，返回领域名 `name` 和用于等待领域的 `fiber`。`ctx.models.unregister(registration)` 返回 `Promise<void>`，等待此注册器拥有的领域完成卸载。 |
| `ModelOperation<Schema, Caller, Output>` | 已就绪的方法签名为 `(input, call) => Promise<Output>`，`input` 是 Schema 解析后的输出类型。`operation.inputSchema` 提供该 Schema。 |
| `ModelCall<Caller>` | 提供类型化的 `caller` 和可选 `signal`。调用方从信任边界确定调用者，方法把信号交给支持取消的工作。 |

`execute(input, call, dependencies)` 的第三个参数只包含方法声明的服务。比如 `inject: ['typeorm']` 的方法通过 `dependencies.typeorm` 使用数据源。只在部分注入分支出现的服务，在类型上是可选属性。业务代码可直接返回结果或抛错，调用方处理对应的返回值或 Promise 拒绝。方法通过注入的 `models` 调用其他领域而出现循环类型推导时，给产生循环的方法显式标注 `execute()` 返回类型。

消费插件声明 `models`、`models.<领域>` 和它实际调用的 `models.<领域>.<方法>`。注册得到领域 Fiber，领域及各方法可有不同的就绪时刻。只有本方法所需的服务都可用时，依赖这个方法的消费插件才激活。一个方法缺少数据库等依赖时，同一领域中依赖已满足的方法仍可用。参见 [HTTP 与数据库的实际注入](test/model.test.js) 和 [依赖类型用例](test/inference.ts)。

领域名在同一注册作用域内唯一。领域注册归调用方 Fiber，卸载调用方会回收所属领域。要单独卸载，保存并传回原注册句柄。方法离开就绪状态后拒绝新调用，清理等待已接收的任务结束。依赖恢复会生成新的方法引用，消费者在自己的就绪作用域内使用当前服务，避免跨卸载缓存方法。`signal` 由方法或下游协作处理。

## 从 HTTP 调用 Model

在快速开始的应用中安装 `http`，用下列路由插件替换示例的调用插件，然后挂载 `httpListener`。Controller 将路径参数映射成领域输入，在边界使用方法的 `inputSchema` 校验一次，已解析的值直接传给方法。加数据库操作时，在方法的 `inject` 中声明 `typeorm`，由配置安装提供者。 [HTTP 监听与注入](../http/README.md) · [TypeORM 事务](../typeorm/README.md)

```ts
import { defineController } from '@ainess/http'
import { getHttpRequestSignal } from '@ainess/http/request-signal'

await app.plugin({
  inject: ['http', 'models', 'models.greetings', 'models.greetings.hello'],
  apply(ctx) {
    ctx.http.route('GET', '/greetings/:name', defineController(async (request, { params }) => {
      const hello = ctx.models.greetings.hello
      const parsed = await hello.inputSchema['~standard'].validate(params.name)
      if (parsed.issues) return request.throw(400, 'Invalid name', { issues: parsed.issues })
      const text = await hello(parsed.value, {
        caller: { salutation: 'Hello' },
        signal: getHttpRequestSignal(),
      })
      return { text }
    }))
  },
}).await()
```

## 按目录装配

每个 `*.model.js` 或 `*.model.mjs` 模块默认导出 `defineModel()` 的返回值，领域名由定义提供。在 Framework 的 `plugins` 中直接配置 Model 目录。

例如把下列定义保存为 `models/health.model.mjs`。在声明了 `"type": "module"` 的包内也可使用 `models/health.model.js`。每个领域保存一个文件。

```js
import { defineModel, defineModelOperation } from '@ainess/model'

export default defineModel('health', {
  status: defineModelOperation({
    schema: { '~standard': { version: 1, vendor: 'health', validate: () => ({ value: undefined }) } },
    execute: () => 'ready',
  }),
})
```

```js
import { defineApp, use } from '@ainess/framework'
import { models } from '@ainess/model'

export default defineApp({
  plugins: [
    use(models, { directory: new URL('./models/', import.meta.url) }),
  ],
})
```

直接使用 Cordis 时，快速开始示例中的安装和手动注册步骤可以合成一次调用。

```ts
await app.plugin(models, { directory: new URL('./models/', import.meta.url) }).await()
```

| 入口 | 使用场景 |
| --- | --- |
| `ModelLoaderOptions` | 主入口和 `@ainess/model/loader` 均导出此类型。接受 `{ directory, extensions?, allowMissing? }` 或 `{ config, mode? }`。路径可以是字符串或 `file:` URL。`mode` 默认 `production`，开发监听使用 `development`。 |
| `@ainess/model/loader` 的 `modelDirectory` | 给已有的 `models` 注册器独立挂载目录。插件注入 `models` 并等待加载完成。 |
| `@ainess/model/loader` 的 `loadModels(ctx, options)` | 在已注入 `models` 的装配插件中等待它。返回 `Promise<readonly ModelRegistration<string>[]>`，可用注册句柄单独卸载领域。 |

直接目录方式需要显式给出 `directory`。相对字符串按工作目录解析，文件名按 `*.model.<扩展名>` 在子目录中递归匹配，扩展名默认 `['.js', '.mjs']`。启用 `allowMissing: true` 时尚未创建的目录按空目录处理。文件名和子目录用于定位模块，领域名取自默认导出的定义。

目录装配先核对默认导出与批内重名，再逐个注册领域。插件等待扫描和领域注册完成，目录中的方法在注册器和各自的注入依赖均就绪后可用。遇到错误会报告来源文件并撤销本次注册。装配期间配置更新触发重启、作用域卸载或失去所需服务时，结束对旧模块导入的等待并撤销本批已注册领域。独立的配置、文件或注册错误仍会传播，已退役的 Fiber 通过 Cordis 日志报告。已开始的模块顶层代码仍会完成，旧批次跳过后续导入及注册。成功后领域由装配插件的 Fiber 管理。使用 [`@ainess/loader`](../loader/README.md) 的 ESM 导入语义，资源初始化适合放在 Cordis 提供者中。

同一 Node.js 运行环境中，`defineModelOperation()`、`defineModel()`、`models` 和目录装配入口可来自不同的同版本安装。

## 类型生成与构建

应用可让类型生成和运行时目录装配共享一份 `ainess.models.json`。以下是默认目录布局，等价于配置 `{}`。

```json
{
  "sourceRoot": "src",
  "runtimeRoot": "dist",
  "directory": "models"
}
```

| 配置项 | 默认及解析规则 |
| --- | --- |
| `sourceRoot` 与 `runtimeRoot` | `src` 和 `dist`，相对配置文件所在目录解析。源码根须已存在，Model 子目录可暂时为空或缺失。 |
| `directory` | `models`，源码根和运行时根共用的相对子目录，须位于各自根内。 |
| `declaration` | `models.generated.d.ts`，相对源码根解析。将输出纳入应用的 `tsconfig.json`。 |
| `sourceExtensions` | `['.ts', '.mts', '.js', '.mjs']`，控制符合 `*.model.*` 的源码扫描。 |
| `runtimeExtensions` | `['.js', '.mjs']`，控制运行时产物。要识别 `.cts` 和 `.cjs`，分别把这两个后缀加入源码和运行时列表，并确保 ESM 导入获得的默认导出就是 Model 定义。宿主直接运行 TypeScript 时可选择允许的源码扩展名。 |

快速开始的 `greetings.model.ts` 也可以保存为 `greetings.model.mts`，NodeNext 编译为 `.mjs` 后从该后缀导入。CommonJS 项目在上述默认扩展名列表分别添加 `.cts` 与 `.cjs`。以下 `health.model.cts` 会编译为具有默认导出语义的 `health.model.cjs`。

```ts
import Model = require('@ainess/model')

export = Model.defineModel('health', {
  status: Model.defineModelOperation({
    schema: { '~standard': { version: 1, vendor: 'health', validate: () => ({ value: undefined }) } },
    execute: () => 'ready',
  }),
})
```

直接编写 `health.model.cjs` 时，使用 `module.exports` 暴露同一形态的定义。宿主需支持 CommonJS 加载本包的 ESM 入口。直接目录选项也可传 `extensions: ['.js', '.mjs', '.cjs']` 装配 CommonJS 文件。

```js
const { defineModel, defineModelOperation } = require('@ainess/model')

module.exports = defineModel('health', {
  status: defineModelOperation({
    schema: { '~standard': { version: 1, vendor: 'health', validate: () => ({ value: undefined }) } },
    execute: () => 'ready',
  }),
})
```

同一个 TypeScript 编译单元共享 `ModelTypes`。在同一个仓库中维护多个独立应用时，每个应用使用自己的 `tsconfig.json`，只纳入该应用手写或生成的 Model 声明。例如，账单和库存应用可以分别声明自己的 `status` Model，并按各自的配置进行类型检查。把返回类型不同的两个 `status` 声明放进同一次检查产生的冲突，属于这个编译边界的已知限制。

`@ainess/model/typegen` 提供两个异步钩子，均以配置的字符串路径或 `file:` URL 为参数。

- `prepareModelBuild(config)` 从源码路径生成声明，返回异步发布函数。生成过程使用静态类型引用并记录运行时产物路径的摘要。编译成功后，发布函数检查预期产物和声明，随后原子提交 `.ainess-models.json`。同一物理声明目录内的生成和发布阶段通过文件锁跨进程串行执行。不同声明目录可以独立推进。应用在锁外编译，使用独立的编译输出目录隔离并行写入。检查失败时保留现有清单，补齐缺失产物后可重试发布。
- `watchModelTypes(config, reportError?)` 监听 Model 文件变动，返回前写入首份声明和 `.ainess-models.dev.json`。开发进程用 `await app.plugin(models, { config, mode: 'development' }).await()` 读取开发清单。从此前共用清单的版本升级时，开发调用添加该模式，生产发布重新运行构建钩子生成生产清单。后续生成串行执行，错误默认交给 `console.error`。错误回调抛出或拒绝时通过 Node.js 警告报告，后续生成继续。退出时等待返回的关闭函数。关闭会丢弃尚未进入生成阶段的刷新，等待已经开始且目标仍有效的刷新完成声明与开发清单，再释放监听。两个文件分别原子替换。应用负责源码编译、提供清单所指产物和安排运行时重启。
- 监听器跟随 `sourceRoot` 与 Model 源目录的符号链接，包括解析到真实目录时经过的中间链接。源码根切换后，扫描和根内的声明输出使用新目标。源码根暂时消失时保留已有声明和开发清单，恢复后重新生成。只有 Model 源目录消失时按空目录更新。切换目标或关闭监听时释放旧监听。声明中的模块路径仍以配置中的源码路径为准。
- 建立或重绑文件监听后会补扫一次，检查监听接入期间可能遗漏的文件变动。
- 首次生成与后续每次刷新最多尝试 8 轮以选定稳定目录。建立监听前若选定的源码根已移走，在同一预算内重新选择。首次生成用尽尝试时释放监听并拒绝，后续刷新用尽尝试时调用 `reportError`，新的文件变动可继续触发刷新。
- 每次刷新扫描选定的 Model 源目录，并解析配置中的声明输出目录。使用符号链接切换自定义声明目录后，下一次 Model 文件变动会向新目标生成声明。提交前核对源码根和 Model 源目录的真实路径及目录身份，即使文件通知延迟、声明写在源码之外，也会识别原路径上的目录替换。任一输入或输出目标切换时，本轮刷新重新选择目标并按需重绑监听。当前声明目录的锁失效及独立 I/O 错误仍交给 `reportError`。
- 发布开发清单时，核对真实运行时目录及其身份。写入期间链接切换或同一路径被新目录替换时，向当前目标补写一次。补写前发现所选物理目录已失效时，首次生成会拒绝启动，后台刷新会调用 `reportError`。
- 生产构建准备时选定实际的源码根与 Model 源目录，Model 源目录缺失时按空集合处理。扫描使用选中的 Model 目录，根内声明输出使用选中的源码根。声明和清单提交前发现任一源目录已切换或在原路径被替换时，拒绝提交。可重新准备并构建当前源码。发布时固定本次产物校验和清单提交的真实运行时目录。提交前发现该物理目录已在原路径被替换时，发布失败，可在产物就绪后重试。目录核验与文件的原子替换是独立操作，发布回调完成前应保留本次构建的物理目录。
- 生成声明和清单时，优先在输出目录的父目录暂存。这样输出目录被移走时，仍可清理临时文件。父目录无写权限或原子替换遇到文件系统边界时，在输出目录内暂存。
- 发布前重新核对 Model 源文件清单。在同一目录内新增、删除或重命名 Model 文件，也需要重新准备和构建。发布失败时保留上一版清单。
- 原路径换成新声明目录后，新目录使用独立的锁。锁过期并由另一个进程接管时，旧进程拒绝提交。多个进程尝试接管同一过期锁时，移除前核对锁目录及其更新时间，之后按当前锁状态继续尝试。移走的目录重新启用时，遗留的锁按 `proper-lockfile` 的过期规则回收。
- 声明锁发生 `ELOCKED` 竞争时，从 25 毫秒开始指数退避，间隔上限为 500 毫秒，最多重试 25 次。权限和只读文件系统错误立即报告。
- 从 2.x 升级到 3.x 时，先结束所有写入同一物理声明目录的开发监听和构建，再统一用 3.x 重启这些进程。两代构建工具使用不同的锁协议。

对于快速开始的示例，删除 `src/app.ts` 中的手动 `ModelTypes` 扩展及其专用导入，把安装和手动注册步骤替换为 `await app.plugin(models, { config: new URL('../ainess.models.json', import.meta.url) }).await()`。在应用根目录保存以下 `build.mjs`，执行 `node build.mjs`，再执行 `node dist/app.js`。

```js
import { execFileSync } from 'node:child_process'
import { prepareModelBuild } from '@ainess/model/typegen'

const project = new URL('./', import.meta.url)
const publish = await prepareModelBuild(new URL('./ainess.models.json', project))
execFileSync('pnpm', ['exec', 'tsc', '-p', 'tsconfig.json'], { cwd: project, stdio: 'inherit' })
await publish()
```

部署时同时带上 JSON 配置和完整的编译目录，包括 `dist/models/.ainess-models.json`。发布校验和配置式 loader 都只检查清单选中的产物及其上级路径，核对路径的实际拼写。一次发布或加载共用解析到的真实目录，便于应用以符号链接切换发布。清单所列文件缺失或不符合加载规则时，错误包含该相对路径。当前模式的清单尚不存在时按运行时目录扫描。TypeScript 的 `.ts`、`.mts`、`.cts` 优先映射到允许的 `.js`、`.mjs`、`.cjs`。对于 `.cts` Model，用 `export =` 导出定义，使加载器收到原生 CommonJS 对象。两个源文件映射到同一个产物路径时会报告冲突并保留既有声明与清单。生成文件使用原子替换，遇到同名手写文件会报错。

配置式加载、生产构建和开发监听用 Loader 解析源码、声明输出和运行时目录。macOS 在原子切换目录链接期间可能从原生 `realpath` 返回 `EINVAL`。此时最多重新解析两次，成功时使用新选定的真实路径。重试耗尽时报告错误。 [Loader 目录解析契约](../loader/README.md#扫描与导入)

## 验证

在仓库根目录运行 `pnpm test`。也可先 `pnpm build`，再运行 `node --test packages/model/test/*.test.js`。测试覆盖真实 HTTP 和 SQLite 接入、依赖变化、在途调用排空、注册回滚、声明生成、构建清单和监听关闭。 [运行时测试](test/model.test.js) · [目录测试](test/loader.test.js) · [类型生成测试](test/typegen.test.js)
