# @ainess/typeorm

宿主提供 TypeORM、所用驱动、实体和 `DataSourceOptions`。在 `plugins` 用 `use(typeorm, options)` 安装，消费者声明 `inject: ['typeorm']`，通过原生 `ctx.typeorm` 取 repository。Model 方法把 `typeorm` 写在自己的 `inject` 中，通过 `execute()` 的第三个参数使用。事务内使用回调的 manager。每个隔离作用域复用其活动数据源，由提供者初始化和关闭。 [TypeORM 手册](https://github.com/cevio/ainess/blob/main/packages/typeorm/README.md)

## 在事务中读写

示例依赖 `@ainess/typeorm`、`@deepseek-ai/cordis`、`typeorm` 和 `sql.js`。将其保存为 `transaction.mjs`，运行 `node transaction.mjs` 应输出 `Ainess`。示例在内存数据库中通过 `synchronize` 创建表。

```js
import { typeorm } from '@ainess/typeorm'
import { Context } from '@deepseek-ai/cordis'
import { EntitySchema } from 'typeorm'

const note = new EntitySchema({
  name: 'Note',
  columns: {
    id: { type: Number, primary: true },
    text: { type: String },
  },
})

const ctx = new Context()
try {
  await ctx.plugin(typeorm, { type: 'sqljs', entities: [note], synchronize: true }).await()
  await ctx.plugin({
    inject: ['typeorm'],
    async apply(ctx) {
      const saved = await ctx.typeorm.transaction(async (manager) => {
        const repository = manager.getRepository(note)
        await repository.insert({ id: 1, text: 'Ainess' })
        return repository.findOneByOrFail({ id: 1 })
      })
      console.log(saved.text)
    },
  }).await()
} finally {
  await ctx.fiber.dispose()
}
```

数据源初始化失败时，提供者的 `Fiber.await()` 报告启动错误。PostgreSQL 已打开主池却在初始化探测时失败，提供者释放该池和探测连接，关闭失败单独记录。修正配置后可重新挂载。卸载先等待消费方完成清理，再关闭连接或连接池。框架应用可把数据源与 Model 装配在同一个 `plugins` 组。 [HTTP、Model 和 TypeORM 示例](../samples/http-model-typeorm/README.md)

通过配置中心装配时，安装可选 peer `@ainess/config-center-client` 并挂载 `configCenter()`。从 `@ainess/typeorm/config-center` 导入 `typeormFromConfig`，调用 `use(typeormFromConfig({ namespace: 'database', paths: [['main']] }), { entities: [note] })`。单路径选择 YAML 选项对象，多路径各选择一个顶层参数，字段名取路径末段。可选的第二个参数提供部分原生 `DataSourceOptions`，覆盖或补充 YAML，`undefined` 沿用 YAML。生效选项变化时先初始化候选，成功后切换，失败时保留当前数据源。旧依赖用原数据源完成清理，再重新启动并取得新数据源。旧数据源等待旧依赖清理后关闭。运行期拒绝启用 `synchronize`、`migrationsRun`、`dropSchema` 和可能自动安装 PostgreSQL 扩展的配置。包手册的直连示例使用 `127.0.0.1:9910`。 [为直连客户端固定地址](config-center-server.md#为直连客户端固定地址) · [可运行的 TypeORM 装配示例](https://github.com/cevio/ainess/blob/main/packages/typeorm/README.md#从配置中心装配)

PostgreSQL 候选启用 `replication`、显式传入 `parseInt8` 或启用 `useUTC` 时保留当前连接。部分复制连接失败时原生驱动可能无法回收副本池，`parseInt8` 和 `useUTC` 分别影响进程内的 pg 模块设置和 `PGTZ`。Oracle 的 `useUTC: true` 会改写进程级 `ORA_SDTZ`，在线候选也会在建连前被拒绝。按启动期配置修改这些选项，并重启进程。 [驱动边界](https://github.com/cevio/ainess/blob/main/packages/typeorm/README.md#从配置中心装配)

SQL.js 通过 `location` 加载文件或同时启用 `autoSave` 和 `autoSaveCallback` 时，先停止应用再应用新配置。旧依赖结束写入后，新实例才读取文件。
