import { applyWithConfig, readConfigOptions, switchWithConfig, type ConfigSubscription } from '@ainess/config-center-client'
import { isTimerDelay, maximumTimerDelay } from '@ainess/runtime'
import { captureFiberScope, waitForFiberActivation, watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Plugin } from '@deepseek-ai/cordis'
import { ownConfiguredListener } from './config-listener.js'
import { ConfiguredHttp, generationKey } from './config-routing.js'
import type { HttpControllerDirectoryOptions } from './controllers.js'
import type { HttpListenerOptions, HttpOptions } from './index.js'

type NativeHttpOverrides = Omit<HttpOptions, 'controllers'> & {
  controllers?: Partial<HttpControllerDirectoryOptions>
}

export type HttpOverrides = NativeHttpOverrides & {
  switchTimeoutMs?: number
}

export type HttpListenerOverrides = Partial<HttpListenerOptions> & {
  replacementTimeoutMs?: number
}

type ConfiguredListenerOptions = HttpListenerOptions & { replacementTimeoutMs: number }

function httpOptions(options: Readonly<Record<string, unknown>>): HttpOptions {
  const { koa, router, controllers } = options
  for (const [name, value] of Object.entries({ koa, router, controllers })) {
    if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) {
      throw new TypeError(`HTTP ${name} must be an options object`)
    }
  }
  if (router) {
    const { caseSensitive, ignoreTrailingSlash, ignoreDuplicateSlashes, maxParamLength } = router as Record<string, unknown>
    for (const [name, value] of Object.entries({ caseSensitive, ignoreTrailingSlash, ignoreDuplicateSlashes })) {
      if (value !== undefined && typeof value !== 'boolean') throw new TypeError(`HTTP router.${name} must be a boolean`)
    }
    if (maxParamLength !== undefined
      && (typeof maxParamLength !== 'number' || !Number.isSafeInteger(maxParamLength) || maxParamLength < 1)) {
      throw new TypeError('HTTP router.maxParamLength must be a positive integer')
    }
  }
  return options as HttpOptions
}

function listenerOptions(options: Readonly<Record<string, unknown>>): ConfiguredListenerOptions {
  const { port, host, prepare, replacementTimeoutMs = 30_000 } = options
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new TypeError('HTTP listener port must be an integer from 0 to 65535')
  }
  if (host !== undefined && typeof host !== 'string') throw new TypeError('HTTP listener host must be a string')
  if (prepare !== undefined && typeof prepare !== 'function') throw new TypeError('HTTP listener prepare must be a function')
  if (!isTimerDelay(replacementTimeoutMs)) {
    throw new RangeError(`replacementTimeoutMs must be an integer from 1 to ${maximumTimerDelay}`)
  }
  return { ...options, replacementTimeoutMs } as unknown as ConfiguredListenerOptions
}

export function httpFromConfig(location: ConfigSubscription): Plugin.Object<HttpOverrides | undefined> {
  const selected = structuredClone(location)
  return {
    name: 'http-from-config',
    inject: ['configCenter'],
    async apply(ctx, overrides) {
      const { switchTimeoutMs = 30_000, ...nativeOverrides } = overrides ?? {}
      if (!isTimerDelay(switchTimeoutMs)) {
        throw new RangeError(`switchTimeoutMs must be an integer from 1 to ${maximumTimerDelay}`)
      }
      const activation = captureFiberScope(ctx)
      const scope = ctx.isolate(generationKey)
      const service = new ConfiguredHttp(ctx, scope, switchTimeoutMs)
      const provider: Plugin.Object<NativeHttpOverrides | undefined> = switchWithConfig(service.target, {
        serviceKey: generationKey,
        subscriptions: [selected],
        parse(snapshot) {
          const options = readConfigOptions(snapshot, selected)
          if (Object.hasOwn(options, 'switchTimeoutMs')) throw new TypeError('switchTimeoutMs is a local HTTP option')
          return options
        },
        resolveOptions: httpOptions,
        preparePublish(candidate, signal) { service.preparePublish(candidate, signal) },
        waitForDrain: (previous, signal) => service.waitForDrain(previous, signal),
      })
      const binding = scope.plugin(provider, nativeOverrides)
      const interrupt = () => binding.dispose()
      const unwatch = watchStartupInterruption(ctx, interrupt)
      const stopDependency = ctx.on('internal/service', key => {
        if (key === 'configCenter' && !activation.isCurrent()) return interrupt()
      })
      try {
        await waitForFiberActivation(ctx, binding)
      } finally {
        unwatch()
        await stopDependency()
      }
    },
  }
}

export function httpListenerFromConfig(location: ConfigSubscription): Plugin.Object<HttpListenerOverrides | undefined> {
  const selected = structuredClone(location)
  return applyWithConfig<ConfiguredListenerOptions, HttpListenerOverrides>({
    name: 'http-listener-from-config',
    inject: ['http'],
    subscriptions: [selected],
    parse(snapshot) {
      const options = readConfigOptions(snapshot, selected)
      if (Object.hasOwn(options, 'replacementTimeoutMs')) throw new TypeError('replacementTimeoutMs is a local HTTP listener option')
      return options
    },
    resolveOptions: listenerOptions,
    async setup(ctx, { initial, signal, onApplyConfig }) {
      const { update, close } = ownConfiguredListener(ctx, ctx.http, initial.replacementTimeoutMs)
      onApplyConfig({
        applyConfig: (next, change) => update(next, change.signal, change.commit),
        dispose: close,
      })
      await update(initial, signal)
    },
  })
}
