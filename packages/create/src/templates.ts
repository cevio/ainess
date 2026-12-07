import { nodeEngine, packageManager, resolveVersions } from './versions.js'

export const templateNames = ['http', 'rsc', 'next', 'micro', 'websocket'] as const
export type TemplateName = typeof templateNames[number]
export type Selection = ReadonlySet<TemplateName>

const templateDependencies: Record<TemplateName, readonly string[]> = {
  http: [],
  rsc: ['@ainess/rsc', '@ainess/rsc-client', 'react-server-dom-webpack'],
  next: ['@ainess/http-next', 'next'],
  micro: ['@ainess/micro', '@ainess/rpc'],
  websocket: ['@ainess/websocket'],
}

export function selectTemplates(requested: readonly string[]): Selection {
  if (requested.length === 0) throw new Error('Select at least one template')
  const known = new Set<string>(templateNames)
  for (const name of requested) {
    if (!known.has(name)) {
      throw new Error(`Unknown template ${JSON.stringify(name)}. Choose ${templateNames.join(', ')}`)
    }
  }
  return new Set(templateNames.filter(name => requested.includes(name)))
}

export function needsHttp(selected: Selection): boolean {
  return selected.has('http') || selected.has('rsc') || selected.has('next')
}

const startApp = 'ainess-start --config-file ./dist/ainess.config.js'
const buildApp = 'node scripts/build.mjs'

async function renderPackage(name: string, selected: Selection, registry?: string): Promise<string> {
  const rsc = selected.has('rsc')
  const next = selected.has('next')
  const web = rsc || next
  const dependencies = ['@ainess/app-start', '@ainess/framework', '@ainess/model', '@deepseek-ai/cordis']
  if (needsHttp(selected)) dependencies.push('@ainess/http')
  if (web) dependencies.push('cross-env', 'react', 'react-dom')
  for (const template of selected) dependencies.push(...templateDependencies[template])

  const devDependencies = ['@types/node', 'typescript']
  if (web) devDependencies.push('@types/react', '@types/react-dom')
  if (next) devDependencies.push('yaml')
  if (rsc) devDependencies.push('@ainess/rsc-site-build')
  const resolved = await resolveVersions([...dependencies, ...devDependencies], registry)
  const packageVersions = (names: readonly string[]) =>
    Object.fromEntries([...names].sort().map(dependency => [dependency, resolved.get(dependency)]))

  const scripts: Record<string, string> = {
    build: buildApp,
    'build:server': web ? 'node scripts/build-server.mjs' : buildApp,
  }
  if (next) scripts['build:next'] = 'node scripts/build-next.mjs'
  if (rsc) scripts['build:rsc'] = 'node scripts/build-rsc.mjs'
  scripts.start = web ? `cross-env NODE_ENV=production ${startApp}` : startApp
  if (web) scripts.dev = buildApp + ' --dev --'
  if (selected.has('micro')) scripts['check:rpc'] = 'node scripts/rpc-echo.mjs'
  return json({
    name,
    private: true,
    type: 'module',
    imports: selected.has('micro') ? { '#micro-service': './micro-service.json' } : undefined,
    engines: { node: nodeEngine },
    packageManager,
    scripts,
    dependencies: packageVersions(dependencies),
    devDependencies: packageVersions(devDependencies),
  })
}

function renderTsconfig(selected: Selection): string {
  const include = ['src/ainess.config.ts', 'src/models/**/*.ts', 'src/services/**/*.ts', 'src/services/**/*.mts']
  if (selected.has('http') && !selected.has('rsc')) include.push('src/controllers/**/*.controller.ts')
  if (selected.has('micro')) include.push('src/controllers/**/*.rpc.ts')
  if (selected.has('websocket')) include.push('src/controllers/**/*.ws.ts')
  return json({
    compilerOptions: {
      target: 'ES2023',
      lib: ['ES2023'],
      types: ['node'],
      module: 'NodeNext',
      resolveJsonModule: selected.has('micro') ? true : undefined,
      strict: true,
      verbatimModuleSyntax: true,
      noEmitOnError: true,
      skipLibCheck: true,
      rootDir: 'src',
      outDir: 'dist/local',
    },
    include,
  })
}

function json(value: object): string {
  return JSON.stringify(value, null, 2) + '\n'
}

function renderReadme(name: string, selected: Selection): string {
  const lines = [
    `# ${name}`, '',
    '```sh', 'pnpm install', 'pnpm build', 'pnpm start', '```', '',
    '默认从 `src/models/` 编译 `*.model.ts` 并装配到 `ctx.models`。`pnpm build` 完成全部选中组件后更新 `dist/ainess.config.js`，供下次启动使用。', '',
    '应用内服务放在 `src/services/`，以 `*.service.ts` 或 `*.service.mts` 默认导出 `defineService()`。启动时从本次发布目录装配。', '',
    '`src/ainess.config.ts` 用数组声明插件和入口。框架先等 `plugins` 与目录服务整组就绪，再按 `entries` 顺序逐个启动入口并等待就绪。', '',
    '用 `pnpm run -- start --env-file .env` 传入环境文件。', '',
  ]
  if (selected.has('rsc') || selected.has('next')) {
    lines.push('用 `pnpm dev` 启动独立开发构建。修改 Ainess 源码后重新运行该命令。单项构建命令生成诊断产物，发布应用请运行 `pnpm build`。', '')
  }
  if (selected.has('http')) lines.push('- HTTP API 可请求 `http://127.0.0.1:3000/api/health`。')
  if (selected.has('rsc')) lines.push('- Ainess RSC 页面位于 `http://127.0.0.1:3000/rsc`，组件位于 `src/view/`。')
  if (selected.has('next')) lines.push('- Next.js 首页位于 `http://127.0.0.1:3000/`，App Router 位于 `src/app/`。')
  if (selected.has('micro')) lines.push('- 在另一个终端运行 `pnpm check:rpc`，通过 Registry 请求 Micro 的 `echo`。')
  if (selected.has('websocket')) {
    const port = needsHttp(selected) ? 3000 : 3002
    lines.push(`- 连接 \`ws://127.0.0.1:${port}/ws/echo\` 后发送文本或二进制消息，可收到回显。`)
  }
  lines.push('', 'Ainess 路由源码放在 `src/controllers/`。运行 `Ctrl+C` 结束应用并等待 Cordis 清理。', '')
  if (needsHttp(selected)) lines.push('HTTP 监听地址可通过 `HTTP_HOST` 和 `HTTP_PORT` 配置。', '')
  if (selected.has('micro')) {
    lines.push('Micro 默认监听 `127.0.0.1:3001`，同进程 Registry 默认监听 `127.0.0.1:9900`。',
      '服务注册和 `pnpm check:rpc` 共用 `micro-service.json` 中的服务名，初始值为创建时的项目名。改包名后仍使用这个服务名。',
      '使用远程 Registry 时，设置 `REGISTRY_HOST`、`REGISTRY_PORT` 和 `REGISTRY_LISTEN=false`。',
      '可用 `MICRO_HOST` 和 `MICRO_PORT` 修改业务监听地址。', '')
  }
  if (selected.has('websocket') && !needsHttp(selected)) {
    lines.push('独立 WebSocket 的地址可通过 `WEBSOCKET_HOST` 和 `WEBSOCKET_PORT` 配置。', '')
  }
  return lines.join('\n')
}

export async function renderProjectFiles(name: string, selected: Selection, registry?: string) {
  const files: Record<string, string> = {
    'package.json': await renderPackage(name, selected, registry),
    'scripts/build-components.mjs': `export const next = ${selected.has('next')}\nexport const rsc = ${selected.has('rsc')}\n`,
    'tsconfig.json': renderTsconfig(selected),
    'README.md': renderReadme(name, selected),
  }
  if (selected.has('micro')) files['micro-service.json'] = json({ name })
  if (selected.has('rsc')) files['pnpm-workspace.yaml'] = 'allowBuilds:\n  esbuild: false\n'
  return files
}
