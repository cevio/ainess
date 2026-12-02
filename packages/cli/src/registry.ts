export async function startRegistry({ host, port }: { host: string, port: number }): Promise<void> {
  const startup = new AbortController()
  const { signal } = startup
  const shutdown = new Promise<void>(resolve => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
  const requestStop = () => startup.abort()
  process.on('SIGINT', requestStop)
  process.on('SIGTERM', requestStop)
  try {
    const { RegistryServer } = await import('@ainess/registry-server')
    if (signal.aborted) return

    const server = await RegistryServer.listen({ host, port }, { signal }).catch((error: unknown) => {
      if (signal.aborted && error instanceof Error && 'code' in error && error.code === 'CANCELLED') return
      throw error
    })
    if (!server) return

    try {
      if (!signal.aborted) {
        const address = server.address
        const hostname = address.host.includes(':') ? `[${address.host}]` : address.host
        process.stdout.write(`Registry listening on tcp://${hostname}:${address.port}\n`)
      }
      await shutdown
    } finally {
      await server.close()
    }
  } finally {
    process.off('SIGINT', requestStop)
    process.off('SIGTERM', requestStop)
  }
}
