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
  const startup = new AbortController()
  const { signal } = startup
  const shutdown = new Promise<void>(resolve => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
  const stop = () => startup.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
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
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (!signal.aborted || (error !== signal.reason && code !== 'CANCELLED' && code !== 'ABORT_ERR')) throw error
  } finally {
    try {
      await server?.close()
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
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
