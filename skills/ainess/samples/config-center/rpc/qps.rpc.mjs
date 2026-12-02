import { RpcMode } from '@ainess/rpc'

export default (ctx) => ({
  mode: RpcMode.Unary,
  handle: () => Buffer.from(String(ctx.get('billingConfig').latest().qps)),
})
