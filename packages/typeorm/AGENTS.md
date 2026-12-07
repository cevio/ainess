# @ainess/typeorm 开发指引

数据源配置、事务和清理示例见[使用手册](README.md)。

- `src/index.ts` 导出 Cordis 运行时插件 `typeorm`，接收 TypeORM 的 `DataSourceOptions`。应用负责提供数据库配置、驱动和实体。消费插件声明 `inject: ['typeorm']`，通过 `ctx.typeorm` 使用原生 `DataSource`。
- 同一个 Cordis 隔离作用域由一个 Fiber 提供 `typeorm` 服务。插件在 `ctx.effect()` 中等待连接初始化，Cordis 激活 Fiber 后才向消费者提供服务。启动错误通过 `Fiber.await()` 传播。
- 连接由提供者生命周期管理。Cordis 等依赖该服务的插件完成清理后，再释放连接或连接池。数据库结构行为由应用传入的 TypeORM 选项决定。
- 原生 PostgreSQL 驱动在打开主池后仍可能在首次数据库或 schema 探测失败。提供者仅在主池已安装且数据源未初始化时调用原生 `driver.disconnect()`，关闭失败记录日志并保留原启动错误。
- `@ainess/typeorm/config-center` 从 `src/config-center.ts` 导出 `typeormFromConfig({ namespace, paths })`，返回接受可选原生选项覆盖的插件，允许只提供 `replication` 的部分字段。固定参数覆盖或补充 YAML，`undefined` 沿用 YAML。实体类、`EntitySchema` 和回调可从代码传入。适配器校验合并后的类型字段、常见连接字段和 schema 操作开关。生效选项变化时复用配置中心客户端的变更调度与已有 `typeorm` 提供者，在独立作用域初始化候选，失败时保留当前数据源。候选就绪后替换依赖，旧数据源等依赖方清理完成后关闭。运行期拒绝 `synchronize`、`migrationsRun`、`dropSchema` 和可能自动安装 PostgreSQL 扩展的配置。首份配置沿用原生启动行为。
- SQL.js 运行期候选使用 `location` 或启用 `autoSave` 与 `autoSaveCallback` 时拒绝切换。并行实例各自持有数据库副本。先停止应用，让旧依赖保存数据，再按新配置启动。
- PostgreSQL 运行期候选使用 `replication` 时拒绝切换，以避免 TypeORM 部分建连失败后遗留副本连接池。首次配置与固定参数入口继续使用原生驱动。
- PostgreSQL 生效配置显式设置 `parseInt8` 或启用 `useUTC` 时拒绝在线重建候选。原生选项分别影响 pg 模块和进程 `PGTZ`。Oracle 候选设置 `useUTC: true` 时也在连接前拒绝，避免改写 `ORA_SDTZ`。固定参数与首次配置保留原生行为。
- Cordis 和 TypeORM 由应用提供为 peer dependencies。`sql.js` 用于测试中的内存 SQLite。运行根目录的 `pnpm test` 验证注入、真实读写、关闭顺序和初始化失败后的重新加载。
- Config Center 客户端是可选 peer，应用选用 `/config-center` 时安装并挂载其 `configCenter()`。配置中心用例使用真实配置流和 `sql.js`，覆盖路径投影、参数校验、切换、失败后保留数据源、拒绝运行期 schema 操作和停机清理。
- 包的运行时与类型入口从 `dist/` 提供。打包验证应检查 tarball 中的主入口、`config-center` 入口的 JavaScript 与类型声明和使用手册。
