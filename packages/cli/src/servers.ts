import { watchShutdown } from '@ainess/app-start/command'

interface ListenAddress {
  host: string
  port: number
}

interface ListeningServer {
  readonly address: ListenAddress
  close(): Promise<void>
}

async function serve(
  label: string,
  listen: (signal: AbortSignal) => Promise<ListeningServer | undefined>,
): Promise<void> {
  const { signal, shutdown, dispose } = watchShutdown()
  let server: ListeningServer | undefined
  try {
    server = await listen(signal)
    if (server && !signal.aborted) {
      const { host, port } = server.address
      const hostname = host.includes(':') ? '[' + host + ']' : host
      process.stdout.write(label + ' listening on tcp://' + hostname + ':' + port + '\n')
      await shutdown
    }
  } catch (error) {
    if (!signal.aborted) throw error
    if (Object.is(error, signal.reason)) return
    const cancelled = error instanceof Error && Object.is(error.cause, signal.reason) && 'code' in error
      && (error.code === 'CANCELLED' || error.code === 'ABORT_ERR')
    if (!cancelled) throw error
  } finally {
    try {
      await server?.close()
    } finally {
      dispose()
    }
  }
}

export function startRegistry(address: ListenAddress): Promise<void> {
  return serve('Registry', async (signal) => {
    const { RegistryServer } = await import('@ainess/registry-server')
    if (!signal.aborted) return RegistryServer.listen(address, { signal })
  })
}

export function startConfigCenter(
  { host, port, directory, registryHost, registryPort }: Partial<ListenAddress> & {
    directory?: string
    registryHost: string
    registryPort: number
  },
): Promise<void> {
  return serve('Config center', async (signal) => {
    const { ConfigCenterServer } = await import('@ainess/config-center-server')
    if (!signal.aborted) {
      return ConfigCenterServer.listen({
        host, port, directory,
        registry: { host: registryHost, port: registryPort },
        signal,
        onError(error) { process.stderr.write(error.message + '\n') },
      })
    }
  })
}
