# @ainess/rsc-next 开发指引

公开入口、宿主配置和验证方式见[使用手册](README.md)。

- Next App Router 管理原生路由、RSC 和 Server Actions。独立 Ainess 构建用精确构建标识加载，在应用指定的浏览器运行时内管理自己的区块。区块 ID 同时用于 Flight 与 SSR/水合的 React ID 前缀。
- 复用 `@ainess/rsc` 的 Flight 解码、模块解析和 Server Functions 传输。额外的运行时、连接和访问权限由应用装配。
- `prepareRscNextRouteFragment()` 从 `withRscNextContentFirst()` 的请求作用域选择区块表示。GET RSC 请求用有界字节流交给 Next，首次文档请求和原生动作沿用 HTML 片段。明确指定表示的装配可分别调用两个准备入口。浏览器独立挂载导航模型，路由缓存保留同一段 Flight 时允许重读。
- HTML 顺序适配器通过 HTTP 监听前的公开 `HttpPrepare` 接口安装，按响应处理正文与脚本顺序。验证覆盖原生 Next 生产 HTML、站内导航和 Server Actions。
- 全页排序配合根布局的 `RscNextDocument`。它在服务端直接返回子树，在客户端每份文档恢复一次脚本位置，再交给 Next 水合。生产浏览器验证原生 JSON-LD 的 SSR 输出、去重和路由卸载，服务端测试验证 Suspense 等待期间的首屏输出。
- 每个独立区块生成有界的 Flight 快照。生产夹具用独立 Suspense 边界验证慢区块挂起期间的首屏和快区块，并验证 Next 站内导航、刷新走 RSC 响应。
- SSR 解码器按不可变 `ssrBuild` 对象和 React 模式复用。构建引用释放后，其解码器可以回收。每次渲染独立管理 Flight、React 模型和取消信号，模块解析失败允许重试。
- 整页排序保留可移动脚本的位置标记。浏览器用 `@ainess/rsc/html/browser` 在每个 Ainess 区块水合前恢复该区块的脚本节点。验证首屏执行一次、等价刷新保留状态、站内导航卸载与重新挂载。
- 文档脚本排序复用 `@ainess/rsc/html` 的整页模式。Next 适配负责 HTTP 压缩、响应元数据与写入生命周期。
- 区块按所属文档的基址解析运行时 URL 和默认构建索引 URL。生产浏览器测试同时覆盖 Next 静态资源 CDN、独立运行时来源和页面构建资源。
- HTTP 写入方通过 `writableNeedDrain` 和 `writableEnded` 观察 HTML 输入流。保留同一个 Node 响应，原生 `finished`、完成回调和事件随实际输出结束。转发已就绪的普通 HTML 时按块合并，压缩端按块刷新。宿主继续拥有升级处理与关闭钩子。
