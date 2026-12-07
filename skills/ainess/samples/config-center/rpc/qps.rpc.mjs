import { RpcMode } from '@ainess/rpc'

export default (ctx) => ({
  mode: RpcMode.Unary,
  handle: () => Buffer.from(String(ctx.billingSettings.qps())),
})
