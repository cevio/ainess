import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import files, { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { models } from '@ainess/model'
import * as typegen from '@ainess/model/typegen'
import { Context } from '@deepseek-ai/cordis'

const exec = promisify(execFile)
const tsc = fileURLToPath(new URL('./bin/tsc', import.meta.resolve('typescript/package.json')))
const { prepareModelBuild, watchModelTypes } = typegen

test('typegen exposes the two framework hooks without a package command', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(Object.hasOwn(manifest, 'bin'), false)
  assert.deepEqual(Object.keys(typegen), ['prepareModelBuild', 'watchModelTypes'])
})

test('the build hook generates inferred types from the same Model directory config used by the loader', async (t) => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const directory = join(project, 'src', 'features', 'models')
  const output = join(project, 'src', 'types', 'models.generated.d.ts')
  await mkdir(join(directory, '.domain'), { recursive: true })
  await writeFile(config, JSON.stringify({
    sourceRoot: 'src',
    runtimeRoot: 'dist',
    directory: 'features/models',
    declaration: 'types/models.generated.d.ts',
    sourceExtensions: ['.ts', '.mts', '.cts'],
    runtimeExtensions: ['.js', '.mjs', '.cjs'],
  }))
  await writeFile(join(directory, '.domain', 'order-actions.model.ts'), `
    import { defineModel, defineModelOperation, type ModelCall } from '@ainess/model'
    import type { StandardSchemaV1 } from '@standard-schema/spec'

    const schema: StandardSchemaV1<string, { orderId: number }> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => ({ value: { orderId: 42 } }),
      },
    }
    export default defineModel('orders', {
      cancelOrder: defineModelOperation({
        schema,
        execute({ orderId }, call: ModelCall<{ userId: string }>) {
          return { orderId, operator: call.caller.userId, status: 'cancelled' as const }
        },
      }),
    })
  `)
  await writeFile(join(directory, 'billing.model.mts'), `
    import { defineModel } from '@ainess/model'
    export default defineModel('billing', {})
  `)
  await writeFile(join(directory, 'inventory.model.cts'), `
    import model = require('@ainess/model')
    export = model.defineModel('inventory', {})
  `)
  await writeFile(join(directory, 'ignored.mts'), 'export default false')

  const appFile = join(project, 'src', 'app.ts')
  const application = `
    import assert from 'node:assert/strict'
    import { models } from '@ainess/model'
    import { Context } from '@deepseek-ai/cordis'

    const app = new Context()
    const call = { caller: { userId: 'staff' } }
    try {
      await app.plugin(models, { config: new URL('../ainess.models.json', import.meta.url) }).await()
      const result = await app.models.orders.cancelOrder({ orderId: 42 }, call)
      const status: 'cancelled' = result.status
      assert.deepEqual(result, { orderId: 42, operator: 'staff', status })
      assert.ok(app.models.billing)
      assert.ok(app.models.inventory)
    } finally {
      await app.fiber.dispose()
    }

    async function testTypes(ctx: Context) {
      const result = await ctx.models.orders.cancelOrder({ orderId: 42 }, call)
      // @ts-expect-error The return value retains the method's literal status type.
      const status: 'pending' = result.status
      // @ts-expect-error The schema provides the parsed input type.
      ctx.models.orders.cancelOrder({ orderId: '42' }, call)
      // @ts-expect-error The caller type comes from the method definition.
      ctx.models.orders.cancelOrder({ orderId: 42 }, { caller: {} })
      // @ts-expect-error Only discovered Models are exposed.
      return ctx.models.orderActions
    }
  `
  await writeFile(appFile, application)
  await writeFile(join(project, 'tsconfig.json'), JSON.stringify({
    extends: fileURLToPath(new URL('../../../tsconfig.base.json', import.meta.url)),
    compilerOptions: { rootDir: 'src', outDir: 'dist' },
    include: ['src'],
  }))

  const build = async () => {
    const publish = await prepareModelBuild(config)
    await exec(process.execPath, [tsc, '-p', project])
    await publish()
  }
  const start = () => exec(process.execPath, [join(project, 'dist', 'app.js')])
  await build()
  const declaration = await readFile(output, 'utf8')
  assert.match(declaration, /\.\.\/features\/models\/\.domain\/order-actions\.model\.js/)
  assert.match(declaration, /\.\.\/features\/models\/billing\.model\.mjs/)
  assert.match(declaration, /\.\.\/features\/models\/inventory\.model\.cjs/)
  assert.doesNotMatch(declaration, /ignored/)
  await start()

  const manifest = join(project, 'dist', 'features', 'models', '.ainess-models.json')
  const published = await readFile(manifest, 'utf8')
  await rename(join(directory, '.domain'), join(directory, '.moved'))
  await rm(join(directory, 'billing.model.mts'))
  await assert.rejects(build(), { stdout: /Property 'billing' does not exist/ })
  assert.equal(await readFile(manifest, 'utf8'), published)

  await writeFile(appFile, application.replace('assert.ok(app.models.billing)', `
    assert.equal(app.get('models.billing', false), undefined)
    // @ts-expect-error Removing a Model removes its type on the next build.
    void (false && app.models.billing)
  `))
  await build()
  const rebuilt = await readFile(output, 'utf8')
  assert.match(rebuilt, /\/\.moved\/order-actions\.model\.js/)
  assert.doesNotMatch(rebuilt, /\.domain|billing/)
  await readFile(join(project, 'dist', 'features', 'models', 'billing.model.mjs'))
  await rename(join(project, 'src'), join(project, 'not-deployed'))
  await start()

  await rm(join(project, 'dist', 'features', 'models', '.moved', 'order-actions.model.js'))
  await assert.rejects(start(), /Model artifact \.moved\/order-actions\.model\.js is missing/)
})

test('regeneration removes deleted Models without executing source modules', async (t) => {
  const directory = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const config = join(directory, 'ainess.models.json')
  const source = join(directory, 'removed.model.mjs')
  const output = join(directory, 'models.generated.d.ts')
  await writeFile(config, JSON.stringify({ sourceRoot: '.', directory: '.' }))
  await writeFile(source, 'throw new Error("Model executed during type generation")')

  await prepareModelBuild(config)
  assert.match(await readFile(output, 'utf8'), /\.\/removed\.model\.mjs/)
  await rm(source)
  await prepareModelBuild(config)
  assert.doesNotMatch(await readFile(output, 'utf8'), /removed/)
})

test('one untyped default export cannot widen the generated Model namespace under skipLibCheck', async (t) => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  await writeFile(join(project, 'known.model.ts'), `
    import { defineModel } from '@ainess/model'
    export default defineModel('known', {})
  `)
  await writeFile(join(project, 'missing-default.model.ts'), 'export const accidental = true')
  await writeFile(join(project, 'wrong-default.model.ts'), 'export default 42')
  const config = join(project, 'ainess.models.json')
  await writeFile(config, JSON.stringify({ sourceRoot: '.', directory: '.' }))
  await prepareModelBuild(config)
  await writeFile(join(project, 'caller.ts'), `
    import type { Context } from '@deepseek-ai/cordis'
    declare const ctx: Context
    void ctx.models.known
    // @ts-expect-error A module without a typed Model default cannot add arbitrary Model names.
    void ctx.models.unknownDomain
  `)
  await writeFile(join(project, 'tsconfig.json'), JSON.stringify({
    extends: fileURLToPath(new URL('../../../tsconfig.base.json', import.meta.url)),
    compilerOptions: { noEmit: true, skipLibCheck: true },
    include: ['*.ts'],
  }))
  await exec(process.execPath, [tsc, '-p', project])
})

test('build preserves an existing source file when it is selected as the declaration output', async (t) => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const source = join(project, 'src', 'app.ts')
  await mkdir(join(project, 'src'))
  await writeFile(source, 'export const app = true\n')
  await writeFile(config, JSON.stringify({ declaration: 'app.ts' }))

  await assert.rejects(prepareModelBuild(config), /refusing to overwrite.*app\.ts/i)
  assert.equal(await readFile(source, 'utf8'), 'export const app = true\n')
})

test('conflicting Model source paths leave the last declaration and manifest intact', async (t) => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const directory = join(project, 'src/models')
  const runtime = join(project, 'dist/models')
  const declaration = join(project, 'src/models.generated.d.ts')
  const manifest = join(runtime, '.ainess-models.json')
  await mkdir(directory, { recursive: true })
  await mkdir(runtime, { recursive: true })
  await writeFile(config, '{}')
  const inventory = `
    import { defineModel } from '@ainess/model'
    export default defineModel('inventory', {})
  `
  await writeFile(join(directory, 'inventory.model.ts'), inventory)
  await writeFile(join(runtime, 'inventory.model.js'), inventory)

  const publish = await prepareModelBuild(config)
  await publish()
  const existing = await Promise.all([readFile(declaration, 'utf8'), readFile(manifest, 'utf8')])
  await writeFile(join(directory, 'inventory.model.js'), `
    import { defineModel } from '@ainess/model'
    export default defineModel('oldInventory', {})
  `)

  await assert.rejects(prepareModelBuild(config), /inventory\.model\.js.*inventory\.model\.ts.*inventory\.model\.js/)
  assert.deepEqual(await Promise.all([readFile(declaration, 'utf8'), readFile(manifest, 'utf8')]), existing)
})

test('publishing missing Model artifacts preserves the last manifest and can be retried', async (t) => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const directory = join(project, 'src/models')
  const runtime = join(project, 'dist/models')
  const manifest = join(runtime, '.ainess-models.json')
  await mkdir(directory, { recursive: true })
  await mkdir(runtime, { recursive: true })
  await writeFile(config, '{}')
  const orders = "import { defineModel } from '@ainess/model'\nexport default defineModel('orders', {})\n"
  const inventory = "import { defineModel } from '@ainess/model'\nexport default defineModel('inventory', {})\n"
  await writeFile(join(directory, 'orders.model.ts'), orders)
  await writeFile(join(runtime, 'orders.model.js'), orders)
  const publishOrders = await prepareModelBuild(config)
  await publishOrders()
  const existing = await readFile(manifest, 'utf8')

  await writeFile(join(directory, 'inventory.model.ts'), inventory)
  const publish = await prepareModelBuild(config)
  await assert.rejects(publish, /Model artifact inventory\.model\.js is missing/)
  assert.equal(await readFile(manifest, 'utf8'), existing)

  await writeFile(join(runtime, 'inventory.model.js'), inventory)
  await publish()
  assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')).files, ['inventory.model.js', 'orders.model.js'])
})

test('a superseded build cannot replace the manifest for the current declaration', async (t) => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const directory = join(project, 'src/models')
  const runtime = join(project, 'dist/models')
  const manifest = join(runtime, '.ainess-models.json')
  await mkdir(directory, { recursive: true })
  await mkdir(runtime, { recursive: true })
  await writeFile(config, '{}')
  const inventory = "import { defineModel } from '@ainess/model'\nexport default defineModel('inventory', {})\n"
  await writeFile(join(directory, 'first.model.ts'), inventory)
  await writeFile(join(runtime, 'first.model.js'), inventory)
  const publishOlder = await prepareModelBuild(config)
  await rename(join(directory, 'first.model.ts'), join(directory, 'second.model.ts'))
  await writeFile(join(runtime, 'second.model.js'), inventory)
  const publishNewer = await prepareModelBuild(config)
  await publishNewer()

  await assert.rejects(publishOlder, /Model declaration .*changed after preparing/)
  assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')).files, ['second.model.js'])
})

test('the declaration generation distinguishes different runtime extensions for the same source', async t => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const source = join(project, 'src/models')
  const runtime = join(project, 'dist/models')
  await mkdir(source, { recursive: true })
  await mkdir(runtime, { recursive: true })
  await writeFile(config, '{}')
  await writeFile(join(source, 'example.model.ts'), '')
  await writeFile(join(runtime, 'example.model.js'), '')
  await writeFile(join(runtime, 'example.model.ts'), '')
  const publishOld = await prepareModelBuild(config)
  await writeFile(config, JSON.stringify({ runtimeExtensions: ['.ts'] }))
  await (await prepareModelBuild(config))()
  await assert.rejects(publishOld, /Model declaration .*changed after preparing/)
  const manifest = await readFile(join(runtime, '.ainess-models.json'), 'utf8')
  assert.deepEqual(JSON.parse(manifest).files, ['example.model.ts'])
})

test('concurrent processes coordinate declaration generation and manifest publication', { timeout: 8_000 }, async t => {
  const project = await realpath(await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url))))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const source = join(project, 'src/models')
  const runtime = join(project, 'dist/models')
  const manifest = join(runtime, '.ainess-models.json')
  await mkdir(source, { recursive: true })
  await mkdir(runtime, { recursive: true })
  await writeFile(config, '{}')
  await writeFile(join(source, 'old.model.ts'), '')
  await writeFile(join(runtime, 'old.model.js'), '')
  const publishOld = await prepareModelBuild(config)
  const gate = new EventEmitter()
  const writingManifest = once(gate, 'writing')
  const continuePublication = once(gate, 'continue')
  const originalRename = files.rename
  const observer = t.mock.method(files, 'rename', async (/** @type {string} */ from, /** @type {string} */ to) => {
    if (to === manifest) {
      gate.emit('writing')
      await continuePublication
    }
    await originalRename(from, to)
  })
  syncBuiltinESMExports()
  const older = publishOld()
  try {
    await Promise.race([writingManifest, older])
    await originalRename(join(source, 'old.model.ts'), join(source, 'new.model.ts'))
    await writeFile(join(runtime, 'new.model.js'), '')
    const newer = exec(process.execPath, ['--input-type=module', '-e', `
      import { prepareModelBuild } from ${JSON.stringify(import.meta.resolve('@ainess/model/typegen'))}
      await (await prepareModelBuild(process.argv[1]))()
    `, config])
    try {
      await Promise.race([newer, delay(700)])
    } finally {
      gate.emit('continue')
      await Promise.all([older, newer])
    }
    assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')).files, ['new.model.js'])
  } finally {
    gate.emit('continue')
    await older.catch(() => {})
    observer.mock.restore()
    syncBuiltinESMExports()
  }
})

test('watching Model sources preserves the deployable manifest until a build publishes', async t => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const source = join(project, 'src/models')
  const runtime = join(project, 'dist/models')
  const manifest = join(runtime, '.ainess-models.json')
  await mkdir(source, { recursive: true })
  await mkdir(runtime, { recursive: true })
  await writeFile(config, '{}')
  await writeFile(join(source, 'old.model.ts'), '')
  await writeFile(join(runtime, 'old.model.js'), `import { defineModel } from '@ainess/model'
    export default defineModel('old', {})`)
  await (await prepareModelBuild(config))()
  await rename(join(source, 'old.model.ts'), join(source, 'new.model.ts'))

  const stop = await watchModelTypes(config)
  const production = new Context()
  const development = new Context()
  t.after(async () => {
    await stop()
    await Promise.all([production.fiber.dispose(), development.fiber.dispose()])
  })
  assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')).files, ['old.model.js'])
  await production.plugin(models, { config }).await()
  assert.ok(production.get('models.old'))

  await writeFile(join(runtime, 'new.model.js'), `import { defineModel } from '@ainess/model'
    export default defineModel('new', {})`)
  await development.plugin(models, { config, mode: 'development' }).await()
  assert.ok(development.get('models.new'))
  assert.equal(development.get('models.old'), undefined)
})

test('the dev hook tracks Model changes until its cleanup function runs', { timeout: 12000 }, async (t) => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const root = join(project, 'src')
  const directory = join(root, 'models')
  const output = join(root, 'models.generated.d.ts')
  await mkdir(root)
  await writeFile(config, JSON.stringify({ directory: 'models' }))

  /** @param {RegExp} expected @param {RegExp} [excluded] */
  async function waitForDeclaration(expected, excluded) {
    const signal = AbortSignal.timeout(3000)
    for (;;) {
      const text = await readFile(output, 'utf8')
      if (expected.test(text) && !excluded?.test(text)) return
      await delay(25, undefined, { signal })
    }
  }

  /** @type {unknown[]} */
  const errors = []
  const stop = await watchModelTypes(config, error => errors.push(error))
  try {
    assert.match(await readFile(output, 'utf8'), /ModelDefinitions = never/)
    await mkdir(directory)
    await writeFile(join(directory, 'orders.model.ts'), 'export default {}')
    await waitForDeclaration(/\.\/models\/orders\.model\.js/)

    await mkdir(join(directory, 'nested'))
    await rename(join(directory, 'orders.model.ts'), join(directory, 'nested', 'orders.model.ts'))
    await waitForDeclaration(/models\/nested\/orders\.model\.js/, /models\/orders\.model\.js/)

    await rm(join(directory, 'nested', 'orders.model.ts'))
    await waitForDeclaration(/ModelDefinitions = never/, /orders/)

    await writeFile(join(directory, 'products.model.mts'), 'export default {}')
    await waitForDeclaration(/models\/products\.model\.mjs/)
    await rename(directory, join(root, 'outside-models'))
    await waitForDeclaration(/ModelDefinitions = never/, /products/)
    await rename(join(root, 'outside-models'), directory)
    await waitForDeclaration(/models\/products\.model\.mjs/)
  } finally {
    await stop()
  }
  assert.deepEqual(errors, [])
  const declaration = await readFile(output, 'utf8')
  const manifest = await readFile(join(project, 'dist', 'models', '.ainess-models.dev.json'), 'utf8')
  assert.deepEqual(JSON.parse(manifest).files, ['products.model.mjs'])
  await rm(join(directory, 'products.model.mts'))
  await delay(150)
  assert.equal(await readFile(output, 'utf8'), declaration)
})

test('the next Model update succeeds when the error reporter throws', { timeout: 6_000 }, async (t) => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const directory = join(project, 'src', 'models')
  const manifest = join(project, 'dist', 'models', '.ainess-models.dev.json')
  const original = join(directory, 'orders.model.ts')
  const conflicting = join(directory, 'orders.model.js')
  await mkdir(directory, { recursive: true })
  await writeFile(config, '{}')
  await writeFile(original, 'export default {}')

  const events = new EventEmitter()
  const reported = once(events, 'reported')
  const reportingFailure = new Error('diagnostic output unavailable')
  const emitWarning = t.mock.method(process, 'emitWarning', () => {})
  const reporter = t.mock.fn((/** @type {unknown} */ error) => {
    events.emit('reported', error)
    throw reportingFailure
  })
  const stop = await watchModelTypes(config, reporter)
  try {
    await writeFile(conflicting, 'export default {}')
    const [error] = await reported
    assert.ok(error instanceof Error)
    assert.match(error.message, /orders\.model\.js.*orders\.model\.ts.*orders\.model\.js/)
    assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')).files, ['orders.model.js'])

    await rm(conflicting)
    await rename(original, join(directory, 'invoices.model.ts'))
    const signal = AbortSignal.timeout(3_000)
    while (!JSON.parse(await readFile(manifest, 'utf8')).files.includes('invoices.model.js')) {
      await delay(25, undefined, { signal })
    }
    assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')).files, ['invoices.model.js'])
    assert.equal(reporter.mock.callCount(), 1)
    assert.equal(emitWarning.mock.callCount(), 1)
    const [warning] = emitWarning.mock.calls[0].arguments
    assert.ok(warning instanceof AggregateError)
    assert.deepEqual(warning.errors, [error, reportingFailure])
  } finally {
    await stop()
  }
})

test('a symlinked Model declaration does not keep retriggering its watcher', { timeout: 6_000 }, async t => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const source = join(project, 'src', 'models')
  const manifest = join(project, 'dist', 'models', '.ainess-models.dev.json')
  await mkdir(source, { recursive: true })
  await files.symlink(source, join(project, 'src', 'types'), 'junction')
  await writeFile(config, JSON.stringify({ declaration: 'types/models.generated.d.ts' }))
  await writeFile(join(source, 'first.model.ts'), 'export default {}')

  const { default: lockfile } = await import('proper-lockfile')
  const acquire = t.mock.method(lockfile, 'lock')
  /** @type {unknown[]} */
  const errors = []
  const stop = await watchModelTypes(config, error => errors.push(error))
  try {
    const initial = acquire.mock.callCount()
    assert.ok(initial >= 1)
    await delay(425)
    const idle = acquire.mock.callCount()
    assert.ok(idle <= initial + 2, `The idle watcher acquired the declaration lock ${idle} times`)

    await writeFile(join(source, 'second.model.ts'), 'export default {}')
    const signal = AbortSignal.timeout(3_000)
    while (!JSON.parse(await readFile(manifest, 'utf8')).files.includes('second.model.js')) {
      await delay(25, undefined, { signal })
    }
    assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')).files, ['first.model.js', 'second.model.js'])
    const updated = acquire.mock.callCount()
    assert.ok(updated > idle)
    await delay(425)
    const idleAfterUpdate = acquire.mock.callCount()
    assert.ok(idleAfterUpdate <= updated + 2, `The completed update retriggered the watcher ${idleAfterUpdate - updated} times`)
    assert.deepEqual(errors, [])
  } finally {
    await stop()
  }
})

test('Model watch follows a symlink through retargeting and recreation of its external target', {
  timeout: 8_000,
}, async t => {
  const project = await mkdtemp(fileURLToPath(new URL('.typegen-', import.meta.url)))
  t.after(() => rm(project, { recursive: true, force: true }))
  const config = join(project, 'ainess.models.json')
  const source = join(project, 'src')
  const alias = join(source, 'models')
  const first = join(source, 'features')
  const second = join(project, 'shared')
  const manifest = join(project, 'dist', 'models', '.ainess-models.dev.json')
  for (const directory of [first, second]) await mkdir(directory, { recursive: true })
  await writeFile(config, '{}')
  await files.symlink(first, alias, 'junction')
  await writeFile(join(first, 'first.model.ts'), 'export default {}')
  await writeFile(join(second, 'second.model.ts'), 'export default {}')
  const errors = /** @type {unknown[]} */ ([])
  const stop = await watchModelTypes(config, error => errors.push(error))
  /** @param {string[]} paths */
  async function expectFiles(paths) {
    const signal = AbortSignal.timeout(1_500)
    let current = JSON.parse(await readFile(manifest, 'utf8')).files
    while (!signal.aborted && JSON.stringify(current) !== JSON.stringify(paths)) {
      await delay(25)
      current = JSON.parse(await readFile(manifest, 'utf8')).files
    }
    assert.deepEqual(current, paths)
  }
  try {
    await expectFiles(['first.model.js'])
    await writeFile(join(first, 'inside.model.ts'), 'export default {}')
    await expectFiles(['first.model.js', 'inside.model.js'])

    await rm(alias)
    await files.symlink(second, alias, 'junction')
    await expectFiles(['second.model.js'])
    await writeFile(join(second, 'outside.model.ts'), 'export default {}')
    await expectFiles(['outside.model.js', 'second.model.js'])
    const output = await readFile(join(source, 'models.generated.d.ts'), 'utf8')
    assert.match(output, /\.\/models\/outside\.model\.js/)
    assert.doesNotMatch(output, /inside\.model\.js/)

    await rename(second, join(project, 'retired'))
    await expectFiles([])
    await mkdir(second)
    await writeFile(join(second, 'restored.model.ts'), 'export default {}')
    await expectFiles(['restored.model.js'])
    assert.deepEqual(errors, [])
  } finally {
    await stop()
  }
})
