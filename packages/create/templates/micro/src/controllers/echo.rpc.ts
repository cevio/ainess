import type { MicroControllerModule } from '@ainess/micro/controllers'
import { RpcMode } from '@ainess/rpc'

const echo: MicroControllerModule = () => ({
  mode: RpcMode.Unary,
  handle: ({ data }) => data,
})

export default echo
