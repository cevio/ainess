# @ainess/typeorm

把原生 TypeORM `DataSource` 注册为 Cordis 的 `typeorm` 服务。宿主依赖 `@ainess/typeorm`、工作区所用的 `@deepseek-ai/cordis`、`typeorm` `^1.1.3` 及数据库驱动。应用提供连接选项、实体和数据库结构策略。 [TypeORM 数据源选项](https://typeorm.io/docs/data-source/data-source-options/)

## 快速开始

两种装配方式都向消费者提供 `ctx.typeorm`。下面的 Framework 示例需要 `@ainess/framework` 和 `sql.js`。按数据源选项的来源选择一个提供者。 [可直接运行的 HTTP、Model 和 TypeORM 示例](../../skills/ainess/samples/http-model-typeorm/README.md)

| 配置来源 | 导入路径 | `plugins` 中的安装方式 |
| --- | --- | --- |
| [固定参数](#不使用配置中心) | `@ainess/typeorm` | `use(typeorm, options)` |
| [配置中心](#从配置中心装配) | `@ainess/typeorm/config-center` | `use(typeormFromConfig({ namespace, paths }), overrides?)`，并挂载 `configCenter()` |

### 不使用配置中心

直接把 `DataSourceOptions` 传给主入口的 `typeorm`。下面使用 `sql.js` 创建内存数据库，并在一个事务中写入和读取数据。保存为 `notes.mjs` 后运行 `node notes.mjs`。

```js
import { defineApp, use } from '@ainess/framework'
import { typeorm } from '@ainess/typeorm'
import { EntitySchema } from 'typeorm'

/** @type {EntitySchema<{ id: number, text: string }>} */
const note = new EntitySchema({
  name: 'Note',
  columns: {
    id: { type: Number, primary: true, generated: true },
    text: { type: String },
  },
})

const running = await defineApp({
  services: false,
  plugins: [
    use(typeorm, { type: 'sqljs', entities: [note], synchronize: true }),
    use({
      inject: ['typeorm'],
      async apply(ctx) {
        const text = await ctx.typeorm.transaction(async (manager) => {
          const repository = manager.getRepository(note)
          const saved = await repository.save({ text: 'through Cordis' })
          const found = await repository.findOneByOrFail({ id: saved.id })
          return found.text
        })
        console.log(text)
      },
    }),
  ],
}).start()
await running.stop()
```

## 公开接口与归属

- 从 `@ainess/typeorm` 导入 `typeorm`，用 `ctx.plugin(typeorm, options)` 安装。插件函数接收 Cordis `Context` 和必填的原生 `DataSourceOptions`，返回等待初始化结束的 `Promise<void>`。Cordis 挂载返回 Fiber，用 `await fiber.await()` 确认就绪。框架应用可以在 `plugins` 组使用 `use(typeorm, options)`。 [应用装配](../framework/README.md)
- 从 `@ainess/typeorm/config-center` 导入 `typeormFromConfig({ namespace, paths })`。工厂返回同样发布 `typeorm` 服务的插件，安装时可用第二个参数传入原生选项子集。返回的插件依赖同组的 `configCenter`。 [装配与覆盖规则](#从配置中心装配)
- 实体、迁移和订阅者在数据源初始化时，由原生 TypeORM 按 `entities`、`migrations`、`subscribers` 选项装配。本包无需配置 Ainess Loader 目录。实体可用代码中的类或上例的 `EntitySchema`，也可写编译产物路径，例如 `entities: ['./dist/entities/*.js']`。迁移类与订阅者可分别放入 `migrations` 和 `subscribers`，由 TypeORM 解析导入和文件模式。YAML 方式也可在本地覆盖中传入这些原生类型。 [TypeORM 数据源选项](https://typeorm.io/docs/data-source/data-source-options/)
- 消费插件声明 `inject: ['typeorm']`。`ctx.typeorm` 是原生 `DataSource`，可用 `getRepository()`、`transaction()` 等方法。事务内统一使用回调的 `manager` 或由它取得的 repository，确保操作落在同一事务中。 [TypeORM DataSource](https://typeorm.io/docs/data-source/data-source/) · [TypeORM 事务](https://typeorm.io/docs/advanced-topics/transactions/)
- 同一个 Cordis 隔离作用域挂载一个 `typeorm` 提供者。消费者共享已初始化的数据源或连接池。连接的初始化和 `destroy()` 由提供者管理，普通查询和事务直接用 `ctx.typeorm`。
- 消费者在数据库就绪后激活。初始化失败由提供者的 `Fiber.await()` 传播，修正配置后可重新挂载。PostgreSQL 已打开主池、随后在数据库或 schema 探测阶段失败时，提供者调用原生驱动释放该连接池和探测连接。关闭失败另记日志，启动仍报告原始失败。卸载时先完成依赖方的清理，再释放数据源。消费者离开作用域时停止自己的后台工作，使其清理在连接仍可用时结束。

## 从配置中心装配

应用安装可选 peer `@ainess/config-center-client`，并在同一个 `plugins` 数组中挂载 `configCenter()` 和 `typeormFromConfig({ namespace, paths })` 返回的插件。下面从 YAML 读取驱动和同步开关，通过本地选项补充 `entities`。先把配置中心启动到 `127.0.0.1:9910`，数据库使用 `sql.js` 驱动。 [以固定地址启动配置中心](../config-center-server/README.md#为直连客户端固定地址) · [配置中心客户端](../config-center-client/README.md)

在配置中心的 `database.config.yaml` 中准备以下配置。

```yaml
main:
  type: sqljs
  synchronize: false
```

把下面的代码保存为 `notes-configured.mjs`，运行 `node notes-configured.mjs` 应输出包含 `answer: 42` 的结果。

```js
import { configCenter } from '@ainess/config-center-client'
import { defineApp, use } from '@ainess/framework'
import { typeormFromConfig } from '@ainess/typeorm/config-center'
import { EntitySchema } from 'typeorm'

const note = new EntitySchema({
  name: 'Note',
  columns: { id: { type: Number, primary: true } },
})

const app = await defineApp({
  services: false,
  plugins: [
    use(configCenter({ address: { host: '127.0.0.1', port: 9910 } })),
    use(
      typeormFromConfig({ namespace: 'database', paths: [['main']] }),
      { entities: [note] },
    ),
  ],
}).start()
try {
  console.log(await app.ctx.typeorm.query('SELECT 42 AS answer'))
} finally {
  await app.stop()
}
```

一个路径选择 YAML 选项对象。多个路径各选择一个顶层选项，以路径末段作为 `DataSourceOptions` 字段，例如 `paths: [['main', 'type'], ['main', 'synchronize']]`。可用 `use()` 或 `ctx.plugin()` 的第二个参数传入部分原生选项，包括实体类、`EntitySchema` 和回调。代码显式传入的值可覆盖或补充 YAML，`undefined` 沿用 YAML，例如 `{ url: process.env.DATABASE_URL }`。普通对象按字段合并，也可只覆盖 `replication` 中的部分字段。数组整体替换。全部选项由配置中心提供时可以省略第二个参数。

适配器校验合并后的数据库类型、常见连接字段和 schema 操作开关。原生 TypeORM 选择驱动并初始化数据源。首份生效配置无效时启动失败。运行期生效选项变化才会在独立的 Cordis 作用域中初始化候选，被代码覆盖的 YAML 字段变化时继续使用当前数据源。串行变更期间只保留最新一份等待中的配置。校验或初始化失败时，配置中心客户端报告错误，原数据源和依赖服务继续运行。

候选数据源就绪后才发布。声明 `inject: ['typeorm']` 的服务用旧数据源完成清理，然后重新执行 `setup()` 或 `apply()` 并取得新数据源。旧数据源在其依赖方完成清理后关闭。消费方在清理中等待在途事务，并释放自己创建的 `QueryRunner`。停机时终止候选发布，等待已开始的原生连接初始化和资源清理。连接等待时限由数据库驱动的参数控制。

运行期候选启用 `synchronize`、`migrationsRun` 或 `dropSchema` 会被拒绝并报告具体字段，当前数据源继续使用。PostgreSQL 候选启用 `installExtensions` 也会被拒绝。候选包含实体或扩展时显式设置 `installExtensions: false`，扩展由部署流程提前安装。`aurora-postgres` 驱动会按实体自动安装扩展，因此运行期拒绝带实体的候选。首份配置和固定参数入口继续支持 TypeORM 原生的启动选项。

SQL.js 候选指定 `location` 或启用 `autoSave` 与 `autoSaveCallback` 时，需要先停止应用，再用新配置启动。即使候选关闭了 `autoSave`，它也会在旧依赖完成写入前从 `location` 加载旧文件快照。此类在线更新会保留当前数据源。

PostgreSQL 候选配置 `replication` 时也需要重启。TypeORM 并行建立副本连接，部分副本失败时可能无法取得已经打开的池。TypeORM 的关闭操作在缺少主池时也无法完成副本清理。初次配置与固定参数入口沿用这一原生复制行为，适配器在候选建连前拒绝在线更新，现有的数据源继续服务。

PostgreSQL 在候选建连前会向整个 pg 驱动模块设置 `parseInt8`，开启 `useUTC` 还会写入进程环境变量 `PGTZ`。生效配置显式设置 `parseInt8`（包括 `false`）或启用 `useUTC` 时，适配器拒绝重建候选，包含本地覆盖的值。两项保留启动期原生用法，修改这些设置时重启进程。

Oracle 的 `useUTC: true` 也属于启动期选项。在线候选启用它时适配器会拒绝更新，避免候选在建连前修改进程级 `ORA_SDTZ`。Oracle 驱动模块上的 `fetchAsString`、`fetchAsBuffer` 和厚客户端初始化状态继续沿用 TypeORM 原生行为，由宿主管理。

## 验证

在仓库根目录运行 `pnpm test`，或运行 `pnpm build` 后执行 `node --test packages/typeorm/test/*.test.js`。测试使用 `sql.js` 验证实际读写，并使用原生 PostgreSQL 驱动注入池和探测故障，覆盖原始错误、候选回收和后续切换。配置流测试也覆盖本地参数、运行期 schema 操作限制、进程共享选项、文件写入保留和清理顺序。 [数据库测试](test/typeorm.test.js) · [配置流测试](test/config-center.test.js)
