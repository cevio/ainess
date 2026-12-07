# 配置中心协议

实现兼容的配置端点时，从 `@ainess/config-center-shared` 导入方法名、服务标识、路径规则、消息类型和编解码。协议通过 `config.watch` RPC 发送订阅请求与快照、增量和心跳，单条流式消息的正文限 8 MiB。兼容子路径 `@ainess/config-center-client/protocol` 公开同一实现。程序可在 Node.js 中直接使用这两个入口。

调用方同时需要本地投影和网络请求时，使用 `prepareConfigWatchRequest()` 取得已校验的 `subscriptions` 与对应的 `bytes`。服务端在接收时使用 `decodeConfigWatchRequest()` 校验网络数据。

[公开协议与编解码示例](https://github.com/cevio/ainess/blob/main/packages/config-center-shared/README.md)
