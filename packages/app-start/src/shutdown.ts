export function watchShutdown(reason?: unknown): {
  signal: AbortSignal
  shutdown: Promise<void>
  abort(cause?: unknown): void
  dispose(): void
} {
  const controller = new AbortController()
  const { signal } = controller
  const abort = (cause: unknown = reason) => controller.abort(cause)
  const stop = () => abort()
  const shutdown = new Promise<void>(resolve => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  return {
    signal,
    shutdown,
    abort,
    dispose() {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    },
  }
}
