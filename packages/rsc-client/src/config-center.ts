import { applyWithConfig, readConfigOptions, type ConfigSubscription } from '@ainess/config-center-client'
import { isAbortFromSignal, waitForSignal } from '@ainess/runtime/abort'
import { waitForFiberActivation, watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Plugin } from '@deepseek-ai/cordis'
import { createSite, type WebOptions } from './site.js'

type WebMetadata = Pick<WebOptions, 'title' | 'lang'>

export function rscClientFromConfig(location: ConfigSubscription): Plugin.Object<WebOptions> {
  const source = structuredClone(location)
  return {
    name: 'rsc-client from configuration',
    async apply(ctx, options) {
      if (typeof options?.directory !== 'string' || !options.directory) {
        throw new TypeError('rscClientFromConfig requires a local publication directory')
      }
      const { name, inject, apply } = createSite(options)
      const localSignal = options.signal
      const site = applyWithConfig<WebMetadata>({
        name,
        inject,
        subscriptions: [source],
        parse(snapshot) {
          const fields = readConfigOptions(snapshot, source)
          for (const key of Object.keys(fields)) {
            if (key !== 'title' && key !== 'lang') throw new TypeError(`Unknown RSC site metadata option "${key}"`)
          }
          return fields
        },
        resolveOptions({ title, lang }) {
          if (title !== undefined && typeof title !== 'string') throw new TypeError('RSC site title must be a string')
          if (lang !== undefined && typeof lang !== 'string') throw new TypeError('RSC site lang must be a string')
          return { title, lang }
        },
        setup(siteCtx, { initial, signal, onApplyConfig }) {
          let metadata = initial
          onApplyConfig({ applyConfig(next) { metadata = next } })
          const startup = localSignal ? AbortSignal.any([signal, localSignal]) : signal
          return apply(siteCtx, { signal: startup, readMetadata: () => metadata })
        },
      })
      const startup = new AbortController()
      const stopWatchingStartup = watchStartupInterruption(ctx, () => startup.abort())
      const signal = localSignal ? AbortSignal.any([startup.signal, localSignal]) : startup.signal
      try {
        signal.throwIfAborted()
        const fiber = ctx.plugin(site, { title: options.title, lang: options.lang })
        await waitForSignal(waitForFiberActivation(ctx, fiber), signal)
      } catch (error) {
        if (!isAbortFromSignal(error, startup.signal)) throw error
      } finally {
        stopWatchingStartup()
      }
    },
  }
}
