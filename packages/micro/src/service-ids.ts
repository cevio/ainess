import { setTimeout as delay } from 'node:timers/promises'
import type { RegistrationRequest } from '@ainess/registry-client'
import { backoffDelay } from '@ainess/runtime'
import { isAbortFromSignal } from '@ainess/runtime/abort'
import type { Context } from '@deepseek-ai/cordis'
import { isTemporaryRegistryError, isMicroCancellation } from './registry-errors.js'

type ServiceIds = RegistrationRequest['services'] | undefined

export function reconcileServiceIds(
  initial: ServiceIds,
  lifetime: AbortSignal,
  apply: (services: ServiceIds, signal: AbortSignal) => Promise<boolean>,
  applyInitial: boolean,
) {
  let desired = initial
  let registered = applyInitial ? undefined : initial
  let needsUpdate = false
  let running: Promise<void> | undefined
  let changing: AbortController | undefined

  async function reconcile(retry: boolean) {
    let attempts = 0
    try {
      while (!lifetime.aborted && (needsUpdate || registered !== desired)) {
        const services = desired
        needsUpdate = true
        const change = changing = new AbortController()
        const signal = AbortSignal.any([lifetime, change.signal])
        try {
          if (await apply(services, signal)) {
            registered = services
            needsUpdate = false
          }
          attempts = 0
        } catch (error) {
          if (lifetime.aborted && isMicroCancellation(error, signal)) return
          if (!lifetime.aborted && change.signal.aborted) {
            attempts = 0
            continue
          }
          if (!retry || !isTemporaryRegistryError(error)) throw error
          try {
            await delay(backoffDelay(100, 1_000, attempts++), undefined, { signal, ref: false })
          } catch (error) {
            if (!isAbortFromSignal(error, signal)) throw error
            attempts = 0
          }
        } finally {
          changing = undefined
        }
      }
    } finally {
      running = undefined
    }
  }

  return {
    select(services: ServiceIds): boolean {
      if (desired === services) return false
      desired = services
      changing?.abort()
      return true
    },
    get running() { return running },
    refresh: (retry: boolean) => running ??= Promise.resolve().then(() => reconcile(retry)),
  }
}

export function watchServiceIds(ctx: Context, signal: AbortSignal, apply: (signal: AbortSignal) => Promise<void>) {
  const selected = () => ctx.get('microServices')
  const registrations = reconcileServiceIds(selected(), signal, async (_services, operation) => {
    await apply(operation)
    return true
  }, false)
  const stop = ctx.on('internal/service', name => {
    if (name !== 'microServices' || signal.aborted || !registrations.select(selected()) || registrations.running) return
    void registrations.refresh(true).catch((error: unknown) => {
      if (!signal.aborted) ctx.logger.error(error)
    })
  })
  return async () => {
    await stop()
    await registrations.running?.catch(() => {})
  }
}
