import { matchesTcpBinding } from '@ainess/runtime'
import { isAbortFromSignal, withStartupSignal } from '@ainess/runtime/abort'
import type { Context } from '@deepseek-ai/cordis'
import { watchStartupInterruption } from '@ainess/runtime/cordis'
import { adapterAccess, adapterFallbacks } from './adapter-access.js'
import type { http } from './index.js'
import { createListener, type HttpListenerOptions } from './listener.js'

export function ownConfiguredListener(ctx: Context, service: InstanceType<typeof http>, replacementTimeoutMs?: number) {
  const access = service[adapterAccess]()
  let active: ReturnType<typeof createListener> | undefined
  let current: HttpListenerOptions | undefined
  let closing: Promise<void> | undefined
  const release = access.claim({
    address() {
      const address = active?.address()
      return address && typeof address !== 'string' ? address : null
    },
    refreshUpgrade: () => active?.refreshUpgrade(),
  })
  const reportError = (error: unknown) => ctx.logger.error(error)

  return {
    async update(options: HttpListenerOptions, signal: AbortSignal, commit?: () => void) {
      signal.throwIfAborted()
      const previous = active
      const address = previous?.address()
      if (previous && current && address && typeof address !== 'string' && matchesTcpBinding(address, current, options)) {
        previous.setShutdownTimeout(options.shutdownTimeoutMs)
        current = options
        commit?.()
        return
      }

      const candidate = createListener(options, reportError, access.upgrades)
      const timeout = previous && replacementTimeoutMs !== undefined ? AbortSignal.timeout(replacementTimeoutMs) : undefined
      const binding = timeout ? AbortSignal.any([signal, timeout]) : signal
      try {
        await withStartupSignal(binding, startup => candidate.open(async (request, response) => {
          adapterFallbacks.set(request, candidate.onRouteMiss)
          try {
            await access.handle(request, response)
          } finally {
            adapterFallbacks.delete(request)
          }
        }, startup))
        binding.throwIfAborted()
        // Registrations may change while opening the candidate. Refresh in the publication turn.
        candidate.refreshUpgrade()
        binding.throwIfAborted()
      } catch (error) {
        await candidate.close().catch(reportError)
        if (isAbortFromSignal(error, timeout)) {
          throw new Error(`HTTP listener replacement timed out after ${replacementTimeoutMs} ms`, { cause: error })
        }
        throw error
      }
      active = candidate
      current = options
      commit?.()
      await previous?.close()
    },
    close() {
      return closing ??= Promise.resolve().then(() => active?.close()).finally(release)
    },
  }
}

/** Let the original fixed listener delegate only when the injected service is configured. */
export async function startConfiguredServiceListener(
  ctx: Context, service: InstanceType<typeof http>, options: HttpListenerOptions,
) {
  const listener = ownConfiguredListener(ctx, service)
  const { identity } = service[adapterAccess]()
  const startup = new AbortController()
  const stopWatching = watchStartupInterruption(ctx, () => startup.abort())
  const stopWatchingService = ctx.on('internal/service', name => {
    if (name === 'http' && ctx.get('http')?.[adapterAccess]().identity !== identity) startup.abort()
  })
  try {
    await listener.update(options, startup.signal)
  } catch (error) {
    await listener.close().catch(cleanup => ctx.logger.error(cleanup))
    if (!startup.signal.aborted || error !== startup.signal.reason) throw error
  } finally {
    stopWatching()
    stopWatchingService()
  }
  if (startup.signal.aborted) await listener.close()
  return listener.close
}
