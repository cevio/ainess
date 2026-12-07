# HTTP、Model 和 TypeORM 示例

复制整个目录到应用目录。需要 Node.js 22.13 及以上的 22.x，或 Node.js 24.11 及以上。包清单包含 Framework、HTTP、Model、TypeORM、Cordis、SQL.js 和启动命令。示例用固定参数连接内存 SQLite，每次启动创建表并写入一条记录。

依赖版本尚未发布时，先按技能安装目录的 `samples/README.md` 配置本地归档，再执行以下命令。 [使用本地构建版本](../README.md#使用本地构建版本)

```sh
pnpm install
pnpm start
```

启动命令加载 `ainess.config.mjs`，等插件和入口就绪后提供 `127.0.0.1:3000`。用 `Ctrl+C` 停止，先排空 HTTP 入口，再释放 Model 和数据库连接。

```sh
curl -i http://127.0.0.1:3000/api/notes/1
curl -i http://127.0.0.1:3000/api/notes/bad
curl -i http://127.0.0.1:3000/api/notes/2
```

第一个请求返回 `200` 和 `{"id":1,"text":"Ainess"}`。第二个请求因 ID 无效返回 `400`。第三个请求因记录缺失返回 `404`。

| 文件 | 职责 |
| --- | --- |
| `ainess.config.mjs` | 装配数据源、Model 目录和 Controller 目录。写入示例数据后再启动监听器。 |
| `note-entity.mjs` | 声明原生 TypeORM 实体。 |
| `models/notes.model.mjs` | 默认导出 Model，`find` 方法声明 `typeorm` 依赖并查询 repository。 |
| `controllers/notes/[id].controller.mjs` | 通过 Cordis 注入 Model 方法。入口使用该方法的 Schema 校验一次，再传入解析结果和请求取消信号。查询公开记录，所以示例传 `caller: null`。 |

运行 `pnpm verify` 会启动一个使用临时端口的独立应用，验证三个 HTTP 结果，再确认 HTTP 监听和数据源已关闭。

完整 API 和配置中心用法见技能安装目录下的 `references/`。 [HTTP 路由与请求取消](../../references/http.md) · [Model 目录和注入](../../references/model.md) · [TypeORM 固定参数与配置中心](../../references/typeorm.md)
