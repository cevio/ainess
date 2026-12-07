# @ainess/model

从 `@ainess/model` 导入 `models`、`defineModel()` 和 `defineModelOperation()`。在 Framework 的 `plugins` 中用 `use(models, { directory })` 或 `use(models, { config })` 装配目录。插件等待扫描和领域注册完成。省略选项时可用 `ctx.models.register(definition)` 显式注册。给已有注册器追加目录时，可从 `@ainess/model/loader` 使用 `modelDirectory`，或在消费插件中注入 `models` 并等待 `loadModels(ctx, options)`。 [Model 手册](https://github.com/cevio/ainess/blob/main/packages/model/README.md)

消费插件声明 `models`、领域和实际调用的方法三个服务键。在入口用方法的 `inputSchema` 校验，再将解析结果和 `{ caller, signal }` 传给方法。每个方法独立等待自己的 `inject`，由 `execute(input, call, dependencies)` 的第三个参数获取服务。卸载时停止接收新调用并等待已接收工作结束，依赖重新就绪后使用当前注入的方法引用。 [HTTP 入口与数据库依赖](http.md#运行-httpmodel-和-typeorm)

目录装配期间更新配置触发重启时，结束对旧模块导入的等待，按新配置装配。已开始的顶层代码仍会完成，旧批次不再注册领域。

同一 Node.js 运行环境中，定义方法、定义领域、注册器和目录装配可从不同的同版本安装加载。HTTP 应用可直接运行示例中的目录装配，观察入口如何校验、调用 Model 和在退出时释放数据库。 [HTTP、Model 和 TypeORM 示例](../samples/http-model-typeorm/README.md)

## 按目录装配并调用

宿主提供 `@ainess/model` 和 `@deepseek-ai/cordis`。将定义保存为 `models/greetings.model.mjs`。

```js
import { defineModel, defineModelOperation } from '@ainess/model'

export default defineModel('greetings', {
  hello: defineModelOperation({
    schema: {
      '~standard': {
        version: 1,
        vendor: 'greetings-example',
        validate(value) {
          if (typeof value === 'string' && value.trim()) return { value: value.trim() }
          return { issues: [{ message: 'Expected a non-empty name' }] }
        },
      },
    },
    execute(name) {
      return `Hello, ${name}!`
    },
  }),
})
```

在同一个应用中保存 `greeting.mjs`，运行 `node greeting.mjs` 应输出 `Hello, Ada!`。

```js
import { models } from '@ainess/model'
import { Context } from '@deepseek-ai/cordis'

const ctx = new Context()
try {
  await ctx.plugin(models, { directory: new URL('./models/', import.meta.url) }).await()
  await ctx.plugin({
    inject: ['models', 'models.greetings', 'models.greetings.hello'],
    async apply(ctx) {
      const hello = ctx.models.greetings.hello
      const parsed = await hello.inputSchema['~standard'].validate(' Ada ')
      if (parsed.issues) throw new TypeError('Invalid greeting input')
      console.log(await hello(parsed.value, { caller: null }))
    },
  }).await()
} finally {
  await ctx.fiber.dispose()
}
```

## 为 Model 生成类型

TypeScript 应用可手动用 `InferModel<typeof definition>` 扩展 `ModelTypes`，也可通过 `@ainess/model/typegen` 集中生成声明。使用集中生成时，在 ESM 应用根目录保存 `ainess.models.json`。

```json
{
  "sourceRoot": "src",
  "runtimeRoot": "dist",
  "directory": "models"
}
```

将 `*.model.ts` 或 `*.model.mts` 定义放到 `src/models/` 并保留默认导出。将 `src/models.generated.d.ts` 纳入应用的 `tsconfig.json`。同仓库中的独立应用各用自己的 `tsconfig.json` 检查，只纳入该应用手写或生成的 Model 声明。同一编译单元共享 `ModelTypes`，跨应用合并时同名但类型不同的声明冲突属于编译边界限制。

在使用 NodeNext 编译到 `dist/` 的应用中，可将以下内容存为 `build.mjs`。

```js
import { execFileSync } from 'node:child_process'
import { prepareModelBuild } from '@ainess/model/typegen'

const root = new URL('./', import.meta.url)
const publish = await prepareModelBuild(new URL('./ainess.models.json', root))
execFileSync('pnpm', ['exec', 'tsc', '-p', 'tsconfig.json'], { cwd: root, stdio: 'inherit' })
await publish()
```

运行 `node build.mjs`。编译成功后，发布函数核对 Model 源文件清单、对应产物和当前声明再写入清单。准备后新增、删除或重命名 Model 文件时，重新准备和构建。给 `models` 传入指向同一配置的 `{ config }`。例如入口位于 `dist/greeting.js` 时，用 `new URL('../ainess.models.json', import.meta.url)`。部署时带上配置、编译产物及 `dist/models/.ainess-models.json`，以便运行时直接加载清单所列文件。

开发流程可用 `watchModelTypes(config, reportError)` 更新声明和 `.ainess-models.dev.json`，并在开发应用使用 `use(models, { config, mode: 'development' })`。监听跟随源码根与 Model 源目录的符号链接，包括解析到真实目录时经过的中间链接。源码根切换后重绑扫描和根内声明输出，源码根暂时消失期间保留已有产物。Model 刷新时解析配置中的声明输出目录。建立或重绑监听后会补扫一次，检查接入期间可能遗漏的文件变动。退出时等待返回的关闭函数。错误回调失败时由 Node.js 发出警告，后续生成继续。应用的编译工具和进程管理器负责更新运行产物和重启。生产清单由 `prepareModelBuild()` 的返回函数校验并发布。 [完整 TypeScript 示例](https://github.com/cevio/ainess/blob/main/packages/model/README.md#快速开始)

首次生成完成后返回清理函数。清理丢弃尚未进入生成阶段的刷新，等待已经开始且目标仍有效的刷新完成声明和开发清单，再关闭监听。提交前核对源码根和 Model 源目录的真实路径及目录身份，可在文件通知到达前识别同路径替换。发现输入或声明输出目标切换时，刷新重新选择目标并按需重绑监听。当前目录的锁失效及独立 I/O 错误仍会报告。

开发清单提交时核对真实运行时目录身份。写入期间链接切换或原路径被新目录替换时，向当前目标补写一次。首次生成和后续每次刷新最多尝试 8 轮以选定稳定的源码和声明输出目录，首次耗尽时清理并拒绝，后台耗尽通过错误回调报告。下一次文件变动可以再次触发刷新。

生产构建钩子使用准备时选定的真实源码根和 Model 源目录。声明或清单提交前发现源目录已切换或在原路径被替换时，重新准备并构建当前目标。产物校验和清单提交使用发布时选定的真实运行时目录。提交前发现该物理目录已被替换时，等产物就绪后重试发布。发布回调完成前保留所选的物理目录。生产和开发都优先在输出目录的父目录暂存生成文件，该处不可写或跨文件系统时在输出目录内暂存。

配置式加载、生产构建和开发监听用 Loader 解析源码、声明输出和运行时目录。macOS 在原子切换目录链接时，若原生 `realpath` 返回 `EINVAL`，最多重新解析两次。

开发刷新和生产发布在同一物理声明目录内跨进程串行写入。不同声明目录独立协调，应用编译在锁外执行。声明目录在原路径被替换后，新目录拥有自己的锁。竞争产生 `ELOCKED` 时最多重试 25 次，权限和只读文件系统错误立即传播。并发接管前核对观察到的过期锁，锁被接管后，旧进程拒绝提交。

从 2.x 升到 3.x 时，先结束所有写入同一声明目录的旧版监听和构建，再用 3.x 统一重启。两代工具使用不同的锁协议。

确保每个 Model 源文件对应唯一的运行时产物路径。比如默认配置下，同目录的 `notes.model.ts` 和 `notes.model.js` 都会映射到 `notes.model.js`，准备构建时会报冲突。
