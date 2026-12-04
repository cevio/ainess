import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import fs, { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { models } from '@ainess/model'
import { loadModels } from '@ainess/model/loader'
import { prepareModelBuild } from '@ainess/model/typegen'
import { waitForSignal } from '@ainess/runtime/abort'
import { Context } from '@deepseek-ai/cordis'
import { copyInstallation } from '../../runtime/test/copy-installation.js'
import { ordersModel } from './fixtures/orders.js'

const fixture = JSON.stringify(import.meta.resolve('./fixtures/orders.js'))

/** @param {import('node:test').TestContext} t */
async function createHarness(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-model-loader-'))
  const app = new Context()
  t.after(async () => {
    await app.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  const registry = await app.plugin(models).await()
  return { app, directory, registry }
}

test('registers Models and operations composed from separate installations', async t => {
  const { app, directory } = await createHarness(t)
  const copy = await copyInstallation(t, new URL('../', import.meta.url))
  const copiedEntry = JSON.stringify(new URL('index.js', copy).href)
  /** @type {typeof import('@ainess/model/loader')} */
  const copiedLoader = await import(new URL('loader.js', copy).href)
  assert.notEqual(copiedLoader.loadModels, loadModels)
  await writeFile(join(directory, 'orders.model.mjs'), `
    import { defineModel } from ${copiedEntry}
    import { ordersModel } from ${fixture}
    export default defineModel('orders', ordersModel.methods)
  `)

  for (const load of [loadModels, copiedLoader.loadModels]) {
    const owner = await app.plugin({ inject: ['models'], apply() {} }).await()
    await load(owner.ctx, { directory })
    assert.deepEqual(await app.models.orders.cancellationPolicy({ status: 'paid' }, { caller: undefined }), {
      canCancel: false,
    })
    await owner.dispose()
    assert.equal(app.get('models.orders'), undefined)
  }
})

test('Model build and configured loading only inspect the selected artifacts', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async (t) => {
  const { app, directory } = await createHarness(t)
  const config = join(directory, 'ainess.models.json')
  const source = join(directory, 'src/models')
  const output = join(directory, 'dist/models')
  const stale = join(output, 'old-release')
  await mkdir(source, { recursive: true })
  await mkdir(output, { recursive: true })
  await writeFile(config, '{}')
  const module = `export { ordersModel as default } from ${fixture}`
  await writeFile(join(source, 'orders.model.mjs'), module)
  await writeFile(join(output, 'orders.model.mjs'), module)
  const publish = await prepareModelBuild(config)
  await publish()
  await mkdir(stale, { mode: 0o000 })
  try {
    await t.test('publishes while an unrelated subtree is unreadable', async () => {
      await publish()
    })
    await t.test('loads the selected Model from the existing manifest', async () => {
      const registered = await loadModels(app, { config })
      assert.deepEqual(registered.map(({ name }) => name), ['orders'])
    })
  } finally {
    await chmod(stale, 0o700)
  }
})

test('configured Model validation and loading retain the selected release directory', async (t) => {
  const { app, directory } = await createHarness(t)
  const source = join(directory, 'src/models')
  const first = join(directory, 'first')
  const second = join(directory, 'second')
  const current = join(directory, 'current')
  const config = join(directory, 'ainess.models.json')
  await Promise.all([source, join(first, 'models'), join(second, 'models')].map(path => mkdir(path, { recursive: true })))
  await writeFile(config, JSON.stringify({ runtimeRoot: 'current' }))
  await writeFile(join(source, 'orders.model.mjs'), `export { ordersModel as default } from ${fixture}`)
  await writeFile(join(first, 'models/orders.model.mjs'), `export { ordersModel as default } from ${fixture}`)
  await writeFile(join(second, 'models/orders.model.mjs'), `export { resourceModel as default } from ${fixture}`)
  await symlink(first, current, 'junction')
  const publish = await prepareModelBuild(config)
  const manifestPath = 'models/.ainess-models.json'

  /** @param {import('node:test').TestContext} subtest @param {string} suffix */
  function changeCurrentAfterReading(subtest, suffix) {
    const original = fs.readFile
    let changed = false
    /** @param {Parameters<typeof fs.readFile>} args */
    async function readThenSwitch(...args) {
      const result = await Reflect.apply(original, fs, args)
      if (!changed && typeof args[0] === 'string' && args[0].endsWith(suffix)) {
        changed = true
        await rm(current)
        await symlink(second, current, 'junction')
      }
      return result
    }
    const read = subtest.mock.method(fs, 'readFile', readThenSwitch)
    syncBuiltinESMExports()
    subtest.after(() => {
      read.mock.restore()
      syncBuiltinESMExports()
    })
  }

  await t.test('publishes to the validated directory if the link switches after validation', async (subtest) => {
    changeCurrentAfterReading(subtest, 'models.generated.d.ts')
    await publish()
    assert.deepEqual(JSON.parse(await readFile(join(first, manifestPath), 'utf8')).files, ['orders.model.mjs'])
    await assert.rejects(readFile(join(second, manifestPath)), { code: 'ENOENT' })
  })

  await rm(current)
  await symlink(first, current, 'junction')
  await publish()
  await t.test('imports from the release whose manifest was read', async (subtest) => {
    changeCurrentAfterReading(subtest, '.ainess-models.json')
    const registrations = await loadModels(app, { config })
    assert.deepEqual(registrations.map(({ name }) => name), ['orders'])
  })
})

test('loads Model definitions by their declared names and keeps each registration accessible', async (t) => {
  const { app, directory } = await createHarness(t)
  await mkdir(join(directory, 'nested'))
  await writeFile(join(directory, 'a.model.mjs'), `export { ordersModel as default } from ${fixture}`)
  await writeFile(join(directory, 'nested', 'another.model.mjs'), `export { resourceModel as default } from ${fixture}`)
  await writeFile(join(directory, 'ignored.model.js'), 'throw new Error("unexpected extension")')
  await writeFile(join(directory, 'ignored.mjs'), 'throw new Error("unexpected suffix")')

  const owner = await app.plugin({ inject: ['models'], apply() {} }).await()
  const registrations = await loadModels(owner.ctx, { directory: pathToFileURL(directory), extensions: ['.mjs'] })
  assert.deepEqual(registrations.map(registration => registration.name), ['orders', 'resource'])
  assert.deepEqual(await app.models.orders.cancellationPolicy({ status: 'paid' }, { caller: undefined }), {
    canCancel: false,
  })
  assert.equal(app.get('models.orders.cancelOrder'), undefined)

  await app.models.unregister(registrations[0])
  assert.equal(app.get('models.orders'), undefined)
  assert.ok(app.get('models.resource'))
  await owner.dispose()
  assert.equal(app.get('models.resource'), undefined)
  assert.ok(app.models)
})

test('validates all default exports before publishing any Model', async (t) => {
  const { app, directory } = await createHarness(t)
  await writeFile(join(directory, 'first.model.mjs'), `export { ordersModel as default } from ${fixture}`)
  await writeFile(join(directory, 'invalid.model.mjs'), 'export default { name: "invalid", methods: {} }')

  await assert.rejects(loadModels(app, { directory }), /invalid\.model\.mjs.*defineModel/)
  assert.equal(app.get('models.orders'), undefined)
})

test('rejects an invalid method definition before mounting any Model in the directory', async (t) => {
  const { app, directory } = await createHarness(t)
  const modelModule = JSON.stringify(import.meta.resolve('@ainess/model'))
  await writeFile(join(directory, 'first.model.mjs'), `export { ordersModel as default } from ${fixture}`)
  await writeFile(join(directory, 'invalid.model.mjs'), `
    import { defineModel } from ${modelModule}
    export default defineModel('resource', { read: { inject: [] } })
  `)

  await assert.rejects(loadModels(app, { directory }), /invalid\.model\.mjs.*defineModelOperation/)
  assert.equal(app.get('models.orders'), undefined)
  assert.equal(app.get('models.resource'), undefined)
})

test('reports both source files when a directory declares the same Model twice', async (t) => {
  const { app, directory } = await createHarness(t)
  for (const file of ['first.model.mjs', 'second.model.mjs']) {
    await writeFile(join(directory, file), `export { ordersModel as default } from ${fixture}`)
  }

  await assert.rejects(loadModels(app, { directory }), /orders.*first\.model\.mjs.*second\.model\.mjs/)
  assert.equal(app.get('models.orders'), undefined)
})

test('rolls back the Models from a directory when a later registration conflicts', async (t) => {
  const { app, directory } = await createHarness(t)
  const existing = app.models.register(ordersModel)
  await existing.fiber.await()
  const policy = app.models.orders.cancellationPolicy
  await writeFile(join(directory, 'a-resource.model.mjs'), `export { resourceModel as default } from ${fixture}`)
  await writeFile(join(directory, 'conflict.model.mjs'), `export { ordersModel as default } from ${fixture}`)

  await assert.rejects(loadModels(app, { directory }), /conflict\.model\.mjs.*models\.orders.*registered/)
  assert.equal(app.get('models.resource', false), undefined)
  assert.equal(app.models.orders.cancellationPolicy, policy)
})

test('configured models fails startup and rolls back earlier directory registrations', async (t) => {
  const { app, directory, registry } = await createHarness(t)
  await registry.dispose()
  await writeFile(join(directory, 'a-resource.model.mjs'), `export { resourceModel as default } from ${fixture}`)
  await writeFile(join(directory, 'conflict.model.mjs'), `export { ordersModel as default } from ${fixture}`)
  await app.plugin((ctx) => { ctx.provide('models.orders', {}) }).await()

  const configured = app.plugin(models, { directory })
  await assert.rejects(configured.await(), /conflict\.model\.mjs.*models\.orders.*registered/)
  assert.equal(app.get('models', false), undefined)
  assert.equal(app.get('models.resource', false), undefined)
})

for (const change of ['update', 'restart', 'parent restart']) {
  test(`models startup with ${change} skips later imports from the original directory`, { timeout: 5000 }, async (t) => {
    const { app, directory, registry } = await createHarness(t)
    await registry.dispose()
    const previous = join(directory, 'previous')
    const replacement = join(directory, 'replacement')
    await Promise.all([mkdir(previous), mkdir(replacement)])
    const key = `ainess-model-update:${directory}`
    const gate = new EventEmitter()
    const laterImport = t.mock.fn()
    gate.on('later-import', laterImport)
    Reflect.set(globalThis, key, gate)

    try {
      await writeFile(join(previous, 'first.model.mjs'), `
        const gate = Reflect.get(globalThis, ${JSON.stringify(key)})
        await new Promise(resolve => {
          gate.once('continue', resolve)
          gate.emit('importing')
        })
        export { ordersModel as default } from ${fixture}
      `)
      await writeFile(join(previous, 'later.model.mjs'), `
        Reflect.get(globalThis, ${JSON.stringify(key)}).emit('later-import')
        export { resourceModel as default } from ${fixture}
      `)
      await writeFile(join(replacement, 'resource.model.mjs'), `export { resourceModel as default } from ${fixture}`)

      const importing = once(gate, 'importing', { signal: AbortSignal.timeout(3000) })
      let options = { directory: previous }
      const owner = change === 'parent restart'
        ? app.plugin(async (ctx) => { await ctx.plugin(models, options).await() })
        : app.plugin(models, options)
      await importing
      options = { directory: replacement }
      if (change === 'restart') owner.rawConfig = options
      const updating = change === 'update' ? owner.update(options) : owner.restart()
      if (change === 'update') {
        await waitForSignal(Promise.resolve(updating), AbortSignal.timeout(1_500))
        assert.ok(app.get('models.resource'))
      }
      gate.emit('continue')
      await updating

      assert.equal(laterImport.mock.callCount(), 0)
      assert.equal(app.get('models.orders', false), undefined)
      assert.ok(app.get('models.resource'))
    } finally {
      gate.emit('continue')
      Reflect.deleteProperty(globalThis, key)
    }
  })
}

for (const retired of ['owner', 'registry', 'configured models', 'configured models parent']) {
  test(`disposing the ${retired} during import skips later imports and Models`, { timeout: 5000 }, async (t) => {
    const { app, directory, registry } = await createHarness(t)
    const key = `ainess-model-loader:${directory}`
    const gate = new EventEmitter()
    const laterImport = t.mock.fn()
    gate.on('later-import', laterImport)
    Reflect.set(globalThis, key, gate)

    try {
      await writeFile(join(directory, 'delayed.model.mjs'), `
        const gate = Reflect.get(globalThis, ${JSON.stringify(key)})
        await new Promise(resolve => {
          gate.once('continue', resolve)
          gate.emit('importing')
        })
        export { ordersModel as default } from ${fixture}
      `)
      await writeFile(join(directory, 'later.model.mjs'), `
        Reflect.get(globalThis, ${JSON.stringify(key)}).emit('later-import')
        export { resourceModel as default } from ${fixture}
      `)

      const importing = once(gate, 'importing', { signal: AbortSignal.timeout(3000) })
      if (retired.startsWith('configured models')) await registry.dispose()
      let owner
      if (retired === 'configured models parent') {
        owner = app.plugin(async (ctx) => {
          await ctx.plugin(models, { directory }).await()
        })
      } else if (retired === 'configured models') {
        owner = app.plugin(models, { directory })
      } else {
        owner = app.plugin({
          inject: ['models'],
          async apply(ctx) {
            await loadModels(ctx, { directory })
          },
        })
      }
      await importing
      const stopping = (retired === 'registry' ? registry : owner).dispose()
      gate.emit('continue')
      await stopping
      await owner.await()
      assert.equal(laterImport.mock.callCount(), 0)
      assert.equal(app.get('models.orders', false), undefined)
      assert.equal(app.get('models.resource', false), undefined)
    } finally {
      gate.emit('continue')
      Reflect.deleteProperty(globalThis, key)
    }
  })
}
