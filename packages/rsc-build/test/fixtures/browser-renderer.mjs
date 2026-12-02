import { once } from 'node:events'
import { isMainThread, workerData } from 'node:worker_threads'
import { RegistryClient } from '@ainess/registry-client'
import { RpcServer } from '@ainess/rpc'
import { RscFunctionError } from '@ainess/rsc'
import { createRscFunctionRpcMethod, createRscRpcMethod } from '@ainess/rsc/micro'
import { loadRscRenderer } from '@ainess/rsc/modules'
import { serveRscWorker } from '@ainess/rsc/worker'

/** @type {{ directories: string[], rpc?: { service: string, registry: import('@ainess/rpc').RpcAddress } }} */
const { directories, rpc } = isMainThread ? JSON.parse(process.argv[2]) : workerData
const modules = await Promise.all(directories.map(directory => loadRscRenderer(directory)))
const loaded = new Map(modules.map(renderer => [renderer.manifest.moduleId, renderer]))

/** @type {import('@ainess/rsc').RscRenderer} */
const renderer = {
  async render(request) {
    const target = loaded.get(request.target.moduleId)
    if (!target) throw new Error(`Unknown module ${request.target.moduleId}`)
    return await target.render(request)
  },
}

/** @type {import('@ainess/rsc').RscFunctionInvoker} */
const functions = {
  async invoke(request) {
    const actions = loaded.get(request.target.moduleId)?.functions
    if (!actions) throw new RscFunctionError('FUNCTION_NOT_FOUND', 'No function provider for this artifact')
    return await actions.invoke(request)
  },
}

if (rpc) {
  const registry = await RegistryClient.connect(rpc.registry)
  try {
    const server = await RpcServer.listen({ host: '127.0.0.1', port: 0 })
    try {
      const drain = server.register(createRscRpcMethod(renderer))
      const drainFunctions = server.register(createRscFunctionRpcMethod(functions))
      const registration = { ...server.address, services: [rpc.service] }
      await registry.discovery.register(registration)
      const stop = once(process, 'message')
      process.send?.('ready')
      await stop
      await registry.discovery.unregister(registration)
      await Promise.all([drain(), drainFunctions()])
    } finally {
      await server.close()
    }
  } finally {
    await registry.close()
    process.disconnect?.()
  }
} else {
  serveRscWorker(renderer, { functions })
}
