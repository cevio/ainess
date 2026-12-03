# @ainess/config-center-shared 开发指引

公开协议和验证示例见[使用手册](README.md)。

- 主入口维护方法名、服务标识、消息类型、路径规则及帧编解码。Server 与 Client 从此包复用。
- `prepareConfigWatchRequest()` 一次校验并生成规范化的订阅和对应请求字节，供调用方分别用于本地投影和发送。接收端使用 `decodeConfigWatchRequest()` 校验传入的字节。
- 运行依赖为 `@ainess/rpc`。文件读取、TCP 连接、重试和业务配置校验由调用方管理。
- 帧测试位于本包，备用导出路径与真实协议装配分别在客户端及服务端验证。运行根目录 `pnpm test`。
