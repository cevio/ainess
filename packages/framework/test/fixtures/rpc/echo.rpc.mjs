import { RpcMode } from '@ainess/rpc'

/** @type {import('@ainess/micro/controllers').MicroControllerModule} */
export default () => ({ mode: RpcMode.Unary, handle: ({ data }) => data })
