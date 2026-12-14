# @ainess/create 开发指引

命令、公开函数、生成目录和验证方式见[使用手册](README.md)。

- `createProject()` 对选择项去重，按固定顺序装配模板，先确认目标目录可用，再解析依赖、检查路径和生成文件。`src/cli.ts` 用 Commander 解析输入、显示帮助和设置退出码，调用同一个函数。
- `templates/base/` 提供公共 Model 示例，其他模板目录保存各自的源码。只有示例健康检查查询示例 Model 的操作。HTTP 和 RSC 路由装配独立于该操作。配置、依赖、TypeScript 编译范围和说明书分别生成一份。`gitignore` 在复制时写为 `.gitignore`，随包分发的模板由 `files` 声明。
- 生成项目依赖 [@ainess/app-start](../app-start/README.md)。`pnpm start` 使用 `ainess-start` 启动发布配置，网页开发脚本解析该包的 `./bin` 来启动同一个命令。注册和配置中心命令由独立安装的完整 CLI 提供。
- Ainess 路由源码共用 `src/controllers/`。普通 HTTP 模板的服务端 TypeScript 构建编译 `.controller.ts`。有 RSC 时 `buildWeb()` 构建共有的 `.controller.ts`、`.controller.tsx` 和 `src/view/` 下的视图。服务器还编译 `.rpc.ts`、`.ws.ts` 和 Model。生产和单项 Next 构建在本次目录的 `next/` 链接源码、复制 `public/` 及用 Next 追踪到的本地配置依赖。追踪从最近声明的工作区开始，独立应用以父目录为范围。配置副本保留被引用文件的相对位置，Next 的构建根选项映射回原工作区。构建和生产启动各自按 Next 阶段加载这份副本。Next 开发进程直接监听项目根源码，开发配置直接引用本次目录的路由类型。Next 在开发模式额外写入根目录的 `next-env.d.ts`，该文件已通过 Git 忽略，生成的类型配置使用各自的声明来源。
- 所有项目用 `@ainess/model` 导出的 `models` 装配本次发布的 Model。生成器在 `scripts/build-components.mjs` 声明所选的 Next 和 RSC 组件。完整的 `pnpm build`、`pnpm dev` 与 `build(options)` 都读取此声明，在同一个 `dist/releases/build-*` 下构建服务端及所选的网页组件。校验本次所需产物后，生产构建用一次原子替换发布 `dist/ainess.config.js`，供生产入口及 Next 路由类型引用。失败只清理本次目录。各次并发构建和开发启动持有独立目录。网页单项构建写入 `dist/artifacts/`。HTTP、Next 和 RSC 共用 HTTP 入口。WebSocket 可复用该入口或独立监听。Micro 用自己的 TCP 入口登记业务服务。
- 服务端编译纳入 `src/services/` 下的 `.ts` 和 `.mts`。生成配置通过相对模块 URL 扫描本次发布的 `server/services/`。生成时至少选择支持目录服务和数组配置的 Framework 1.2.0。生成的 `plugins` 和 `entries` 使用数组。插件和目录服务同组，入口按下标顺序逐项等待就绪。构建会为没有服务声明的项目准备空目录。打包集成测试向生成项目添加服务定义，并从编译后的发布入口启动及调用。
- 生成的构建命令从编译前开始处理 `SIGINT` 和 `SIGTERM`。中断时先等待编译子进程停下，再清理本次尚未发布的目录，并以 `130` 或 `143` 退出。最终入口替换开始前检查中断。`scripts/build.mjs` 的 `build()` 支持调用方传入 `signal`，进程信号接线由命令入口负责。开发应用启动之后，信号交给应用进程处理停机。开发命令等待应用进程退出后回收本次目录，启动失败也回收。子进程因信号退出时按 `128 + 信号编号` 返回退出码。
- Next 配置追踪范围内的符号链接指向同一发布的目标副本，使相对导入仍从模块的真实位置解析。发布含文件符号链接的配置时，构建宿主须允许创建文件符号链接。
- Next 模板的开发依赖 `yaml` 负责解析应用根的 `pnpm-workspace.yaml`，支持 pnpm 使用的 YAML 合并键。该文件用 `packages` 字符串列表声明应用根工作区。只有安装策略时，沿用父级工作区或独立应用范围。查找工作区时跳过缺失的 `package.json`，读取或解析失败会报告源文件。
- RSC 模板用开发依赖 `@ainess/rsc-site-build` 生成站点。`@ainess/app-start` 加载生产配置，配置通过 `@ainess/rsc-client` 装配已发布产物。
- Micro 模板的 Registry 登记和 `pnpm check:rpc` 从 `#micro-service` 导入项目根目录的 `micro-service.json`。文件记录创建时的服务名，程序生成的包名可以独立变更。`pnpm check:rpc` 通过 `services: false` 在客户端关闭目录扫描，服务端仍从发布目录加载服务。只部署构建产物时随项目清单保留该配置文件。
- 每次生成查询 npm `latest`，优先选择最新可用版本。发生依赖冲突时在所选包范围内尝试较早的兼容发布，包括 Ainess 适配器。React、React DOM、RSC 运行时使用同一个版本，Next 按这个共同版本选择兼容发布。Registry URL 禁止内嵌凭据。整个请求及正文读取遇到暂时网络故障、超时、HTTP 408、429 或 5xx 时重试一次。格式错误直接报告。解析失败发生在写入项目之前，目标文件以独占写入方式创建。
- 运行 `pnpm test` 检查 31 种非空组合、版本解析、同时创建同一目标和编译中断清理。打包验证需在构建工作区后另行执行 `pnpm --filter @ainess/create test:packed`，通过本地测试 registry 安装当前打包产物。非工作区依赖可能从上游下载。验证单项、多选、环境文件、请求及退出。HTTP 用例从空的安装目录重新安装生产依赖并核对范围，Micro 用例修改包名后验证 RPC 自检。
