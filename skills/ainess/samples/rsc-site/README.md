# Controller TSX 站点示例

将整个目录复制到应用目录，使用 Node.js `^22.13.0 || >=24.11.0` 和 pnpm。构建与运行使用同一组 React 依赖和同一个 `NODE_ENV`。

示例所需的 Ainess 版本发布后可直接安装。使用尚未发布的版本时，先在 Ainess 技能原安装目录查看 `samples/README.md` 的「使用本地构建版本」，完成归档映射，再回到复制后的目录执行以下命令。 [使用本地构建版本](../README.md#使用本地构建版本)

```sh
pnpm install
NODE_ENV=production pnpm build
NODE_ENV=production pnpm start
```

示例的 `pnpm-workspace.yaml` 为 esbuild 选择随安装提供的平台二进制，省去它的安装脚本。复制目录时保留此文件，使用本地构建版本时也保留 `allowBuilds` 设置。

`build.mjs` 调用 `buildWeb()`，将 Controller、RSC 页面和共用布局发布至 `release/`，成功后打印生成的路由。目标目录须是新路径。重新构建时把旧发布移走，或者在构建脚本与应用配置中改用新目录，并给新发布设置新的 `buildId`。

`ainess.config.mjs` 从 `release/` 挂载固定参数网站。当默认端口被占用时，为 `pnpm start` 指定 `PORT`。在另一终端验证，端口有变时同步替换下列地址。

```sh
curl -fsS http://127.0.0.1:3000/ | grep -Fq '<h1>RSC 图书目录</h1>'
curl -fsS http://127.0.0.1:3000/books/example | grep -Fq '<h1>图书 example</h1>'
```

首页和详情页由同一监听器服务。浏览器打开首页，点击「查看示例图书」即可浏览详情。用 `Ctrl+C` 停止应用，`ainess-start` 等待监听器与站点 Worker 关闭。

| 文件 | 作用 |
| --- | --- |
| `src/controllers/index.controller.tsx` | 注册 `GET /`，将静态导入的 `Catalog` 元素交给 `renderPage()`。 |
| `src/controllers/books/[id].controller.tsx` | 注册 `GET /books/:id`，将 `params.id` 作为 `Book` 的 props。 |
| `src/pages/` | 默认导出两页的 React 服务端组件。 |
| `src/web/layout.tsx` | 默认导出接收 `children` 的共享布局，供服务端渲染与浏览器水合。 |

这个示例在代码中设置发布目录、标题和语言。将来需要从配置中心更新文档元数据时，使用 `@ainess/rsc-client/config-center` 的 `rscClientFromConfig()` 装配同一发布目录。 [网站手册](https://github.com/cevio/ainess/blob/main/packages/rsc-client/README.md#从配置中心更新文档元数据)
