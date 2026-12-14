import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildRscModule } from '@ainess/rsc-build'
import { verifyRscArtifact } from '@ainess/rsc/artifact'

const root = fileURLToPath(new URL('./fixtures/module/', import.meta.url))
const dependencies = fileURLToPath(new URL('../node_modules/', import.meta.url))
const renderArtifact = fileURLToPath(new URL('./fixtures/server-function-flight.mjs', import.meta.url))
const run = promisify(execFile)

/**
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string>} sources
 * @param {string} [entry]
 */
async function setup(t, sources, entry = 'page.tsx') {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-rsc-actions-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await symlink(dependencies, join(directory, 'node_modules'), 'junction')
  await Promise.all(Object.entries(sources).map(([name, source]) => writeFile(join(directory, name), source)))
  const outputDir = join(directory, 'result')
  return {
    directory,
    outputDir,
    build: (sourceRoot = root) => buildRscModule({
      root: sourceRoot,
      outputDir,
      moduleId: 'actions',
      buildId: 'first',
      entries: { main: { source: join(directory, entry) } },
    }),
  }
}

test('finds action and client boundaries when the source root is a symbolic link', async t => {
  const { directory, build } = await setup(t, {
    'page.tsx': `
      import Client from './client';
      import action from './actions';
      export default function Page() { return <Client action={action} />; }
    `,
    'client.tsx': `'use client'; export default function Client() { return null; }`,
    'actions.ts': `'use server'; export default async () => 'ok';`,
  })
  const alias = join(directory, 'alias')
  await symlink(directory, alias, 'junction')
  const manifest = await build(alias)
  assert.equal(manifest.functions?.length, 1)
  assert.ok(manifest.targets.ssr)
  assert.ok(manifest.targets.browser)
})

test('publishes explicitly exported async functions without bundling their implementations for clients', async (t) => {
  const { outputDir, build } = await setup(t, {
    'package.json': JSON.stringify({ type: 'module' }),
    'page.tsx': `
      import Client from './client';
      import action, { execute, 'run task' as runTask, save } from './actions';
      export default function Page() { return <Client actions={[action, execute, runTask, save]} />; }
    `,
    'client.tsx': `
      'use client';
      export default function Client({ actions }: { actions: Array<() => Promise<unknown>> }) {
        return <button onClick={() => actions[0]()}>Run</button>;
      }
    `,
    'actions.ts': `
      'use server';
      import { randomUUID } from 'node:crypto';
      import marker from './marker.cjs';
      export interface Options { value: string }
      export type { Mode } from './types';
      type Action = () => Promise<string>;
      export function execute(): Promise<string>;
      export async function execute() { return marker + randomUUID(); }
      export const save = (async () => 'saved') satisfies Action;
      export { execute as 'run task' };
      export default execute;
    `,
    'marker.cjs': `module.exports = require('node:path').basename('/server implementation marker');`,
    'types.ts': `export type Mode = 'only a type';`,
  })

  const manifest = await build()
  assert.ok(manifest.functions)
  assert.equal(manifest.functions.length, 4)
  assert.equal(new Set(manifest.functions).size, 4)
  assert.deepEqual(manifest.functions, [...manifest.functions].sort())
  assert.deepEqual(await verifyRscArtifact(outputDir), manifest)
  assert.ok(manifest.targets.browser)
  assert.ok(manifest.targets.ssr)
  const code = await readFile(join(outputDir, manifest.targets.server), 'utf8')
  assert.match(code, /registerRscServerReference/)
  assert.match(code, /functionIds/)
  assert.match(code, /server implementation marker/)
  for (const id of manifest.functions) assert.ok(code.includes(JSON.stringify(id)))
  const { stdout: flight } = await run(process.execPath, ['--conditions=react-server', renderArtifact, outputDir])
  for (const id of manifest.functions) assert.ok(flight.includes(`"id":"actions/first/${id}"`))
  for (const file of manifest.files.filter(({ path }) => /^(browser|ssr)\/.+\.m?js$/.test(path))) {
    const client = await readFile(join(outputDir, file.path), 'utf8')
    assert.doesNotMatch(client, /server implementation marker|node:crypto|registerRscServerReference/)
  }
})

test('publishes a function reached by a server-only build', async (t) => {
  const { build } = await setup(t, {
    'page.tsx': `
      import action from './actions';
      export default async function Page() { return action(); }
    `,
    'actions.ts': `'use server'; export default async () => 'ok';`,
  })
  const manifest = await build()
  assert.deepEqual(manifest.targets, { server: 'server.mjs' })
  assert.equal(manifest.functions?.length, 1)
})

test('rejects direct imports of function implementations in the client graph', async (t) => {
  const { build } = await setup(t, {
    'page.tsx': `import Client from './client'; export default function Page() { return <Client />; }`,
    'client.tsx': `
      'use client';
      import action from './bridge';
      export default function Client() { return <button onClick={() => action()}>Run</button>; }
    `,
    'bridge.ts': `export { default } from './actions';`,
    'actions.ts': `'use server'; export default async () => 'ok';`,
  })
  await assert.rejects(build(), (error) => {
    assert.ok(error instanceof AggregateError)
    assert.equal(error.errors.length, 2)
    for (const cause of error.errors) {
      assert.ok(cause instanceof Error)
      assert.match(cause.message, /actions\.ts.*use server.*client graph/i)
    }
    return true
  })
})

test('rejects unsupported Server Function declarations at build time', async (t) => {
  const invalidAsync = /use server.*export "default".*async function/i
  const cases = /** @type {const} */ ([
    ['inline directives', `export default async function Page() { 'use server'; return 'ok'; }`, /inline.*use server/i],
    ['both module directives', `'use client'; 'use server'; export default async () => 'ok';`,
      /both.*use client.*use server/i],
    ['runtime re-exports', `'use server'; export { action as default } from './implementation';`,
      /use server.*re-export/i],
    ['synchronous functions', `'use server'; export default function action() { return 'ok'; }`, invalidAsync],
    ['async generators', `'use server'; export default async function* action() { yield 'ok'; }`, invalidAsync],
  ])
  for (const [name, source, expected] of cases) {
    await t.test(name, async (subtest) => {
      const { build } = await setup(subtest, {
        'page.tsx': `import action from './actions'; export default function Page() { return action(); }`,
        'actions.ts': source,
        'implementation.ts': `export async function action() { return 'ok'; }`,
      })
      await assert.rejects(build(), expected)
    })
  }
})

test('rejects a use server module as a render entry', async (t) => {
  const { build } = await setup(t, {
    'actions.ts': `'use server'; export default async () => 'ok';`,
  }, 'actions')
  await assert.rejects(build(), /entry main.*server component/i)
})
