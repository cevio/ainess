import { once } from 'node:events'
import { isMainThread, workerData } from 'node:worker_threads'
import { RegistryClient } from '@ainess/registry-client'
import { createRscFunctionRpcMethod, createRscRpcMethod } from '@ainess/rsc/micro'
import { loadRscRenderer } from '@ainess/rsc/modules'
import { serveRscWorker } from '@ainess/rsc/worker'
import { RpcServer } from '@ainess/rpc'

/** @type {{ directory: string; service?: string; registry?: import('@ainess/rpc').RpcAddress }} */
const options = isMainThread ? JSON.parse(process.argv[2]) : workerData
const renderer = await loadRscRenderer(options.directory)
if (!renderer.functions) throw new Error('The fixture must expose a Server Function')

if (options.service && options.registry) {
  const registry = await RegistryClient.connect(options.registry)
  try {
    const rpc = await RpcServer.listen({ host: '127.0.0.1', port: 0 })
    try {
      const drainRender = rpc.register(createRscRpcMethod(renderer))
      const drainFunctions = rpc.register(createRscFunctionRpcMethod(renderer.functions))
      const registration = { ...rpc.address, services: [options.service] }
      await registry.discovery.register(registration)
      const stop = once(process, 'message')
      process.send?.('ready')
      await stop
      await registry.discovery.unregister(registration)
      await Promise.all([drainRender(), drainFunctions()])
    } finally {
      await rpc.close()
    }
  } finally {
    await registry.close()
    process.disconnect?.()
  }
} else {
  serveRscWorker(renderer, { functions: renderer.functions })
}
