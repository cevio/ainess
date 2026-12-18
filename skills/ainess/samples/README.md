# Ainess 可运行示例

在已安装的技能目录打开本页，按下面的 README 选择一个示例，再把对应目录复制到独立项目。示例依赖清单使用本仓库的公开接口。所需版本尚未发布时，先完成下面的本地构建安装，再回到示例执行启动命令。 [使用本地构建版本](#使用本地构建版本)

| 示例 | 验证内容 |
| --- | --- |
| [HTTP 与 WebSocket 共端口](http-websocket/README.md) | 用同一个 HTTP 监听器提供路由与 WebSocket，可用固定参数或配置中心装配。另有[独立和共享入口透明代理](http-websocket/README.md#透明反向代理)示例。 |
| [HTTP、Model 与 TypeORM](http-model-typeorm/README.md) | 通过 Controller 校验输入、调用目录 Model，再查询数据库。 |
| [Redis 目录缓存](redis-cache/README.md) | 发现缓存定义，通过注入回源并验证命中。 |
| [RSC 站点构建](rsc-site/README.md) | 构建 Controller TSX、布局和页面，再将发布目录装配到 HTTP。 |
| [Micro 与配置中心](config-center/README.md) | 服务声明 YAML 订阅，通过 Registry 调用 RPC，验证更新和失败保留。 |

## 使用本地构建版本

示例所需的接口尚未发布时，可以从 Ainess 源码检出生成安装归档。在 Ainess 仓库根目录执行以下命令，记下输出的归档目录。

```sh
pnpm install
pnpm build
archive_dir=$(mktemp -d)
pnpm -r pack --pack-destination "$archive_dir"
printf '%s\n' "$archive_dir"
```

进入复制后的示例目录。用实际归档目录替换下面的 `/absolute/path/to/archives`。脚本读取归档里的包名，将示例直接和间接使用的 Ainess 依赖都指向本地归档，并保留示例自带的 pnpm 安装设置。

```sh
node --input-type=module - "/absolute/path/to/archives" <<'JS'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const archiveDirectory = resolve(process.argv[2])
const overrides = {}
for (const name of readdirSync(archiveDirectory)) {
  if (!name.endsWith('.tgz')) continue
  const archive = join(archiveDirectory, name)
  const manifest = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json'], { encoding: 'utf8' }))
  if (manifest.name.startsWith('@ainess/')) overrides[manifest.name] = `file:${archive}`
}
const entries = Object.entries(overrides).sort()
if (!entries.length) throw new Error('归档目录中没有 Ainess 包')
const mapping = ['overrides:', ...entries.map(([name, path]) =>
  `  ${JSON.stringify(name)}: ${JSON.stringify(path)}`,
)].join('\n')
const current = execFileSync('pnpm', ['config', 'get', '--location', 'project', '--json', 'overrides'], {
  encoding: 'utf8',
}).trim()
if (current && JSON.parse(current) !== null) {
  process.stdout.write(mapping + '\n')
  console.error('把上面的映射合并到现有的 overrides 后再安装')
  process.exitCode = 1
} else {
  appendFileSync('pnpm-workspace.yaml', '\n' + mapping + '\n')
}
JS
```

脚本成功后执行安装。已有 `overrides` 时，脚本会打印待合并的映射，合并后再执行安装。

```sh
pnpm install
```

依赖装好后，按示例的 README 运行。
