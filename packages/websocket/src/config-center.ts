import { applyWithConfig, readConfigOptions, switchWithConfig, type ConfigSubscription } from '@ainess/config-center-client'
import { isTimerDelay, maximumTimerDelay } from '@ainess/runtime'
import type { Plugin } from '@deepseek-ai/cordis'
import { configureWebSocketListener } from './configured-listener.js'
import { configureWebSocketService, nativeWebSocketKey, waitForOwnedFiber } from './configured-service.js'
import type { WebSocketListenerOptions, WebSocketOptions } from './index.js'

export type WebSocketOverrides = Partial<Omit<WebSocketOptions, 'routes'>> & {
  routes?: Partial<NonNullable<WebSocketOptions['routes']>>
  switchTimeoutMs?: number
}

export function websocketFromConfig(location: ConfigSubscription): Plugin.Object<WebSocketOverrides | undefined> {
  const source = { namespace: location.namespace, paths: location.paths.map(path => [...path]) }
  return {
    name: 'websocket configuration',
    inject: ['configCenter'],
    async apply(ctx, overrides) {
      const { switchTimeoutMs = 30_000, ...nativeOverrides } = overrides ?? {}
      if (!isTimerDelay(switchTimeoutMs)) {
        throw new RangeError(`switchTimeoutMs must be an integer from 1 to ${maximumTimerDelay}`)
      }
      const { scope, candidate, preparePublish, publish } = configureWebSocketService(ctx, switchTimeoutMs)
      const subscription = switchWithConfig(candidate, {
        serviceKey: nativeWebSocketKey,
        subscriptions: [source],
        parse(snapshot) {
          const options = readConfigOptions(snapshot, source)
          if (Object.hasOwn(options, 'switchTimeoutMs')) throw new TypeError('switchTimeoutMs is a local WebSocket option')
          return options
        },
        resolveOptions: options => options as WebSocketOptions,
        preparePublish(generation) { preparePublish(generation) },
      })
      if (await waitForOwnedFiber(ctx, scope.plugin(subscription, nativeOverrides as Partial<WebSocketOptions>))) publish()
    },
  }
}

export function websocketListenerFromConfig(
  location: ConfigSubscription,
): Plugin.Object<Partial<WebSocketListenerOptions> | undefined> {
  const source = { namespace: location.namespace, paths: location.paths.map(path => [...path]) }
  return applyWithConfig<WebSocketListenerOptions>({
    name: 'websocket-listener',
    inject: ['websocket'],
    subscriptions: [source],
    parse: snapshot => readConfigOptions(snapshot, source),
    resolveOptions(options) {
      if (options.host !== undefined && typeof options.host !== 'string') throw new TypeError('host must be a string')
      return options as unknown as WebSocketListenerOptions
    },
    async setup(ctx, { initial, signal, onApplyConfig }) {
      const listener = configureWebSocketListener(ctx, ctx.websocket)
      onApplyConfig({
        applyConfig(next, { signal, commit }) { return listener.update(next, signal, commit) },
        dispose: listener.close,
      })
      await listener.update(initial, signal)
    },
  })
}
