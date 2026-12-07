import { defineApp, defineService, use, type InferService } from '../dist/index.js'
import type { Context } from '@deepseek-ai/cordis'

function required(_ctx: Context, _options: { port: number }) {}
function optional(_ctx: Context, _options: { host?: string } = {}) {}

const plugins = [use(optional), false] as const
const entries = [false, use(required, { port: 0 }), use(optional, { host: '127.0.0.1' })] as const
defineApp({ plugins, entries })
defineApp(() => ({ plugins, entries: [false] }))
defineApp(async ({ signal }) => {
  signal?.throwIfAborted()
  return { plugins: [use(optional)], entries }
})

// @ts-expect-error Named plugin groups are unsupported.
defineApp({ plugins: { service: use(optional) } })
// @ts-expect-error Named entry groups are unsupported.
defineApp({ entries: { listener: use(required, { port: 0 }) } })
// @ts-expect-error Config factories must also return array groups.
defineApp(() => ({ entries: { listener: use(required, { port: 0 }) } }))

// @ts-expect-error A plugin array only accepts installation entries or false.
defineApp({ plugins: [true] })
// @ts-expect-error An entry array must wrap a Cordis plugin with use().
defineApp({ entries: [required] })

// @ts-expect-error The factory must return an application config.
defineApp(() => 42)

// @ts-expect-error Required Cordis plugin options must be supplied.
use(required)
// @ts-expect-error Options use the plugin's own types.
use(required, { port: '3000' })

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly serviceDependency: { value: number }
    readonly counter: InferService<typeof counter>
  }
}

const counter = defineService('counter', {
  inject: ['serviceDependency'],
  async setup(ctx, { signal }) {
    signal.throwIfAborted()
    ctx.effect(() => () => {})
    // @ts-expect-error Only declared services are available in setup.
    ctx.counter
    return { read: () => ctx.serviceDependency.value }
  },
})
const name: 'counter' = counter.name
const read: InferService<typeof counter>['read'] = () => 1
defineApp({ services: false, plugins: [counter] })
defineApp({ services: new URL('./services/', import.meta.url) })
defineApp({ services: 'src/services' })
defineService('plain', { setup: () => ({ ready: true }) })
// @ts-expect-error A service provides an API.
defineService('void', { setup() {} })
// @ts-expect-error Configuration adapters use the public setup and inject options.
defineService('withConfig', { config: {}, setup: () => ({}) })
