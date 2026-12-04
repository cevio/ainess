import { once } from 'node:events'
import { RegistryServer } from '@ainess/registry-server'

RegistryServer.listen = async () => {
  const alive = setInterval(() => {}, 1000)
  try {
    const stopping = once(process, 'SIGTERM')
    process.kill(process.pid, 'SIGTERM')
    await stopping
  } finally {
    clearInterval(alive)
  }
  throw Object.assign(new Error('Independent Registry startup failure'), { code: 'CANCELLED' })
}
