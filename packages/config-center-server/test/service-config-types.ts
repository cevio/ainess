import { configCenter, readConfigValue, subscribeConfig } from '@ainess/config-center-client'
import { defineApp, defineService, use, type InferService } from '@ainess/framework'

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly preferences: { fallback: boolean }
    readonly auditPolicy: InferService<typeof auditPolicy>
  }
}

const auditPolicy = defineService('auditPolicy', subscribeConfig({
  inject: ['preferences'],
  subscriptions: [{ namespace: 'audit', paths: [['enabled']] }],
  parse(snapshot) {
    const enabled = readConfigValue(snapshot, 'audit', ['enabled'])
    return { enabled: typeof enabled === 'boolean' ? enabled : undefined }
  },
  async setup(ctx, { config, signal, onApplyConfig }) {
    signal.throwIfAborted()
    const fallback: boolean = ctx.preferences.fallback
    // @ts-expect-error The adapter's internal dependency is private to the wrapper.
    ctx.configCenter
    let enabled = config.initial.enabled ?? fallback
    onApplyConfig({
      current: config.initial,
      async applyConfig(next, { current, signal, commit }) {
        signal.throwIfAborted()
        if (next.enabled === current.enabled) return
        // @ts-expect-error Configuration shape is inferred from parse.
        next.unknownField
        enabled = next.enabled ?? fallback
        commit()
      },
    })
    return { shouldRecord: () => enabled }
  },
}))

const call: InferService<typeof auditPolicy>['shouldRecord'] = () => true
defineApp({
  services: false,
  plugins: [auditPolicy, use(configCenter({ address: { host: '127.0.0.1', port: 9910 } }))],
})
