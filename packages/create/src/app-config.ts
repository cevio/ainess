import { needsHttp, type Selection } from './templates.js'

const parsePort = String.raw`function port(name: string, fallback: number): number {
  const value = process.env[name]
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!/^\d+$/.test(value) || parsed > 65_535) {
    throw new TypeError(name + ' must be an integer between 0 and 65535')
  }
  return parsed
}`

export function renderAppConfig(selected: Selection): string {
  const http = selected.has('http')
  const rsc = selected.has('rsc')
  const next = selected.has('next')
  const micro = selected.has('micro')
  const websocket = selected.has('websocket')
  const httpHost = needsHttp(selected)

  const imports: string[] = []
  if (rsc || next) imports.push("import { fileURLToPath } from 'node:url'")
  imports.push("import { defineApp, use } from '@ainess/framework'", "import { models } from '@ainess/model'")
  const setup: string[] = [parsePort]
  if (next) setup.push(
    "const nextDir = fileURLToPath(new URL('../next/', import.meta.url))",
    "const projectDir = fileURLToPath(new URL('../../../../', import.meta.url))",
  )
  if (rsc) setup.push("const publication = fileURLToPath(new URL('../rsc/', import.meta.url))")
  if ((http && !rsc) || micro || websocket) {
    setup.push("const controllers = new URL('./controllers/', import.meta.url)")
  }
  if (http) setup.push("const modelDependencies = ['models', 'models.app', 'models.app.status']")

  const plugins = ["models: use(models, { directory: new URL('./models/', import.meta.url) }),"]
  const entries: string[] = []
  if (httpHost) {
    imports.push("import { http, httpListener } from '@ainess/http'")
    plugins.push(http && !rsc
      ? 'http: use(http, { controllers: { directory: controllers, inject: modelDependencies } }),'
      : 'http: use(http),')
    const options = [
      "  host: process.env.HTTP_HOST ?? '127.0.0.1',",
      "  port: port('HTTP_PORT', 3000),",
    ]
    if (next) {
      imports.push("import { httpNext } from '@ainess/http-next'")
      options.push('  prepare: prepareNext,')
    }
    entries.push(['http: use(httpListener, {', ...options, '}),'].join('\n'))
  }
  if (rsc) {
    imports.push("import { rscClient } from '@ainess/rsc-client'")
    const inject = http ? ', inject: modelDependencies' : ''
    plugins.push(`rsc: use(rscClient({ directory: publication${inject} })),`)
  }
  if (micro) {
    imports.push("import { micro, microListener } from '@ainess/micro'",
      "import microService from '#micro-service' with { type: 'json' }")
    plugins.push(`micro: use(micro, {
  registry: {
    host: process.env.REGISTRY_HOST ?? '127.0.0.1',
    port: port('REGISTRY_PORT', 9900),
    listen: process.env.REGISTRY_LISTEN !== 'false',
  },
  services: [microService.name],
  controllers: { directory: controllers },
}),`)
    entries.push(`micro: use(microListener, {
  host: process.env.MICRO_HOST ?? '127.0.0.1',
  port: port('MICRO_PORT', 3001),
}),`)
  }
  if (websocket) {
    imports.push(httpHost
      ? "import { websocket } from '@ainess/websocket'"
      : "import { websocket, websocketListener } from '@ainess/websocket'")
    plugins.push("websocket: use(websocket, { routes: { directory: controllers, prefix: '/ws' } }),")
    if (httpHost) {
      imports.push("import { websocketHttp } from '@ainess/websocket/http'")
      plugins.push('websocketHttp: use(websocketHttp),')
    } else {
      entries.push(`websocket: use(websocketListener, {
  host: process.env.WEBSOCKET_HOST ?? '127.0.0.1',
  port: port('WEBSOCKET_PORT', 3002),
}),`)
    }
  }

  const indent = next ? '  ' : ''
  const groups = indentLines(`  plugins: {
${indentLines(plugins.join('\n'), '    ')}
  },
  entries: {
${indentLines(entries.join('\n'), '    ')}
  },`, indent)
  const app = next
    ? `export default defineApp(() => {
  const dev = process.env.NODE_ENV === 'development'
  const prepareNext = httpNext({ dir: dev ? projectDir : nextDir, dev, routing: 'koa-first' })
  return {\n${groups}\n  }\n})`
    : `export default defineApp({\n${groups}\n})`
  return [imports.join('\n'), ...setup, app, ''].join('\n\n').trimEnd() + '\n'
}

function indentLines(value: string, indent: string): string {
  return value.split('\n').map(line => indent + line).join('\n')
}
