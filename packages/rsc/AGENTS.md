# @ainess/rsc 开发指引

公开入口、生命周期和装配示例见[使用手册](README.md)。

- 本地装配可用 `openRscArtifact()` 一次验证不可变产物。由同一 `@ainess/rsc` 模块实例提供的 `getRscBuildAssets()` 和 `startRscArtifactWorker()` 接受该句柄，身份检查与 `isVerifiedRscArtifact()` 共用。自定义 Worker 和按路径调用的独立入口各自验件。构建与验件共用普通文件遍历和字节摘要。包构建从工作区目录中解析到的实际 React 依赖生成公开 Flight 版本常量。

- 渲染契约收发框架无关的命名入口、应用输入和请求上下文。运行时按模块、构建和入口匹配，渲染流为单次消费的字节序列。Worker 和 Micro 随渲染请求透传宿主给定的 React ID 前缀。`close()` 负责清理本次调用。
- 构建清单和校验规则归 `/manifest` 和 `/artifact`。装载时验证预期运行时组合、完整文件和 SHA-256，然后在部署方管理的不可变目录中解析实际入口。
- 服务端入口开始 ESM 求值后，`loadRscRenderer` 通过 `@ainess/runtime/abort` 随取消信号结束该调用的等待。Node 继续求值同一模块，其他装载调用可继续完成。Worker 关闭超时复用 `@ainess/runtime` 的 Node 定时器范围校验。
- 清单可按加载顺序声明 `styles`，每项引用一个已声明的公开文件。HTTP 资源处理器按样式声明提供 CSS 媒体类型。
- `/flight` 子入口各自在 React Server Components、普通 Node SSR 或浏览器环境运行。编码阶段生成包含模块与构建身份的客户端引用。解码器只从应用批准的构建解析客户端模块。应用装配共享 React。
- SSR 和浏览器解码器在根模型失败时释放上游，在根模型就绪后继续接收延迟数据。SSR 销毁仍在读取的 Node 流或通过 Node 适配器清理迭代器；浏览器读到流末尾时释放读取锁。
- 应用装配 HTML 文档时先输出 SSR 正文，再在 `</body>` 前依次输出 import map、内联 Flight 数据和水合脚本。独立 Flight 响应沿各自的字节流传输。
- `/html` 用 `parse5-html-rewriting-stream` 在原始 UTF-8 HTML 中识别并保留脚本。`prepareRscHtmlScripts()` 校验一次脚本预算，装配后的整页和片段转换器独立计量字节。转换结束或销毁时释放内部缓存及解析器，调用方持有的片段脚本仍可读取。HTTP 头、压缩及水合由宿主处理。
- 需要水合脚本原位置的宿主使用成对的文档注释，水合前等待 `/html/browser` 恢复当前子树的原始节点。浏览器入口独立于 Node 的 HTML 分词器，复用 `@ainess/runtime` 观察解析等待的取消。真实浏览器回归覆盖解析中重叠恢复、阻止信号事件传播时的取消、缺失标记恢复与脚本执行次数。
- `/http`、`/worker`、`/micro` 复用同一个渲染契约。HTTP 适配由宿主注册路由。Worker 拥有独立的 React 模块环境，Micro 负责已存在的 RPC 连接和流控。应用使用 Cordis Fiber 管理自己创建的资源。
- Micro 渲染适配把打开渲染器及读取 Flight 期间的 `RscRenderError` 映射为 `NOT_FOUND`，其他错误沿用 RPC 的错误处理。RPC 帧层限制 OPEN 数据大小，适配层解析并接受符合 RSC 调用契约的 JSON。
- Server Functions 使用独立的调用契约。引用绑定模块、构建和公开函数 ID，已加载的服务端入口按清单分发。浏览器调用器由每个解码器显式注入。HTTP 宿主在读取请求体前完成授权，提供方校验参数和应用权限。Worker 与 Micro 传递调用参数的字节和结果 Flight，框架只在消费响应时启动函数，取消按同一调用信号传递。
- 浏览器 Server Functions 的内置 HTTP 传输复用 `@ainess/runtime` 管理响应等待。取消时保留原信号原因，传输释放迟到的响应体，浏览器解码器管理已经交付的 Flight 流。
- HTTP 函数处理器在发送首个 Flight 字节前识别不同包实例的 `RscFunctionError`。Worker 和 Micro 的提供方派发也识别不同包实例的 `RscFunctionError` 和 `RscRenderError`。跨实例识别要求 Error 对象具有自身的错误名称和已声明的错误码。
- HTTP Flight 和函数处理器复用 `@ainess/runtime/abort`，请求取消时结束对请求准备、提供方开流及函数首个有效 Flight 字节的等待。迟到的流由 HTTP 适配释放一次，提供方继续管理自己的工作并可响应取消信号。已经报告的独立失败沿用 HTTP 错误处理。验件和入口加载也保留文件操作与导出的独立失败。
- HTTP 函数处理器用同一个信号控制调用及结果流，该信号接受请求断开和可选宿主取消。HTTP 渲染和函数响应都把其实际使用的流取消信号登记到 `@ainess/http/request-signal`，让 HTTP 按流关联取消和故障报告。读取未完成的上传时，取消会关闭原生请求以结束等待。处理器在判定首个 Flight 字节前跳过空块，空流正常结束仍是成功响应。Worker 函数响应首次读取时发送一次消费通知，后续字节沿原生可传输流流控。Worker 和 Micro 读取与清理均失败时，完成清理后通过流报告读取错误。Worker 的 `close()` 仍可读取清理结果。
- `src/flight/build-codecs.ts` 提供包内构建函数，生成词法作用域内绑定模块加载器的 React 解码器。项目运行时直接消费生成产物。React 运行时和可选接入包由宿主提供，esbuild 仅用于包构建。
- 包级测试覆盖构建校验、真实 React 编解码、Worker、HTTP、Registry/TCP、慢流和并发。`@ainess/rsc-build` 的浏览器集成测试覆盖实际独立构建、SSR、水合与两种传输。
