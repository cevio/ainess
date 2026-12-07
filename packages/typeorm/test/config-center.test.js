import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { configCenter, readConfigValue, watchConfig } from '@ainess/config-center-client'
import {
  configMessageFrames, configWatchMethod, decodeConfigWatchRequest, encodeConfigMessage,
} from '@ainess/config-center-client/protocol'
import { typeorm } from '@ainess/typeorm'
import { typeormFromConfig } from '@ainess/typeorm/config-center'
import { Context } from '@deepseek-ai/cordis'
import { DataSource as NativeDataSource, EntitySchema, QueryFailedError } from 'typeorm'
import { use } from '../../framework/dist/index.js'
import { RpcMode, RpcServer } from '../../rpc/dist/index.js'

/** @typedef {import('@ainess/config-center-client').ConfigSubscription} ConfigSubscription */
/** @typedef {import('@ainess/config-center-client').ConfigValue} ConfigValue */
/** @typedef {import('typeorm').DataSource} DataSource */

/**
 * @param {import('node:test').TestContext} t
 * @param {ConfigSubscription} location
 * @param {Record<string, ConfigValue>} initial
 */
async function startConfigCenter(t, location, initial) {
  const events = new EventEmitter()
  const updates = new EventEmitter()
  /** @param {string} name */
  const next = name => once(events, name, { signal: t.signal })
  const server = await RpcServer.listen({
    host: '127.0.0.1', port: 0,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ data, signal }) {
        assert.deepEqual(decodeConfigWatchRequest(data).subscriptions, [location])
        const pending = on(updates, 'publish', { signal })
        let revision = 0
        try {
          yield* configMessageFrames(encodeConfigMessage({
            type: 'snapshot', epoch: 'database', revision,
            configs: [{ namespace: location.namespace, values: Object.entries(initial).map(([key, value]) => ({
              path: [key], value,
            })) }],
          }))
          for await (const [changes] of pending) {
            yield* configMessageFrames(encodeConfigMessage({
              type: 'delta', epoch: 'database', revision: ++revision, namespace: location.namespace, changes,
            }))
          }
        } catch (error) {
          if (!signal.aborted) throw error
        } finally {
          await pending.return?.()
          events.emit('closed')
        }
      },
    }],
  })
  const ctx = new Context()
  t.after(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await server.close()
    }
  })
  ctx.plugin(configCenter({
    address: server.address,
    onError(error) { events.emit('error reported', error) },
  }))
  return {
    ctx,
    events,
    next,
    address: server.address,
    /** @param {ConfigValue} value */
    publish(value) { updates.emit('publish', [{ op: 'set', path: ['main'], value }]) },
  }
}

test('publishes the initialized data source while dependents drain on the old source', {
  timeout: 5_000,
}, async t => {
  const location = { namespace: 'database', paths: [['main']] }
  const { ctx, events, next, publish } = await startConfigCenter(t, location, {
    main: { type: 'sqljs', synchronize: false },
  })
  const disposed = /** @type {DataSource[]} */ ([])
  let releaseCleanup = () => {}
  const released = new Promise(resolve => { releaseCleanup = () => resolve(undefined) })
  let pauseCleanup = true
  ctx.plugin({
    inject: ['typeorm'],
    async apply(child) {
      const source = child.typeorm
      assert.deepEqual(await source.query('SELECT 42 AS answer'), [{ answer: 42 }])
      child.effect(() => async () => {
        assert.equal(child.typeorm, source)
        assert.deepEqual(await source.query('SELECT 42 AS answer'), [{ answer: 42 }])
        events.emit('draining', source)
        if (pauseCleanup) await released
        disposed.push(source)
      })
      events.emit('ready', source)
    },
  })

  const initialReady = next('ready')
  const provider = ctx.plugin(typeormFromConfig(location))
  await Promise.all([provider.await(), initialReady])
  const initial = ctx.get('typeorm')
  assert.ok(initial?.isInitialized)
  assert.equal(initial.options.synchronize, false)

  const destroyed = next('destroyed')
  void destroyed.catch(() => {})
  const destroy = initial.destroy.bind(initial)
  t.mock.method(initial, 'destroy', async () => {
    await destroy()
    events.emit('destroyed')
  })
  const draining = next('draining')
  const restarted = next('ready')
  void restarted.catch(() => {})
  publish({ type: 'sqljs', logging: ['error'] })
  /** @type {DataSource | undefined} */
  let updated
  try {
    assert.deepEqual(await draining, [initial])
    updated = ctx.get('typeorm')
    assert.ok(updated?.isInitialized)
    assert.notEqual(updated, initial)
    assert.deepEqual(updated.options.logging, ['error'])
    assert.deepEqual(await updated.query('SELECT 7 AS answer'), [{ answer: 7 }])
    assert.equal(initial.isInitialized, true)
    assert.deepEqual(disposed, [])
  } finally {
    pauseCleanup = false
    releaseCleanup()
  }
  assert.deepEqual(await restarted, [updated])
  await destroyed
  assert.equal(initial.isInitialized, false)

  const closed = next('closed')
  await provider.dispose()
  await closed
  assert.deepEqual(disposed, [initial, updated])
  assert.equal(updated.isInitialized, false)
  assert.equal(ctx.get('typeorm'), undefined)
})

test('keeps the original data source and dependents on invalid options or initialization failure', {
  timeout: 5_000,
}, async t => {
  const location = { namespace: 'database', paths: [['main']] }
  const { ctx, events, next, publish } = await startConfigCenter(t, location, { main: { type: 'sqljs' } })
  let setups = 0
  let cleanups = 0
  ctx.plugin({
    inject: ['typeorm'],
    apply(child) {
      setups++
      child.effect(() => () => { cleanups++ })
      events.emit('ready')
    },
  })
  const ready = next('ready')
  await Promise.all([ctx.plugin(typeormFromConfig(location)).await(), ready])
  const initial = ctx.get('typeorm')
  assert.ok(initial?.isInitialized)

  const invalidEntity = fileURLToPath(new URL('./fixtures/invalid-entity.js', import.meta.url))
  const rejectedOptions = /** @type {const} */ ([
    [{}, 'type'],
    [{ type: 'sqljs', synchronize: 'false' }, 'synchronize'],
    [{ type: 'sqljs', entities: [invalidEntity] }, 'primary column'],
    [{ type: 'sqljs', synchronize: true }, 'synchronize'],
    [{ type: 'sqljs', migrationsRun: true }, 'migrationsRun'],
    [{ type: 'sqljs', dropSchema: true }, 'dropSchema'],
    [{ type: 'postgres', installExtensions: 'false' }, 'installExtensions'],
    [{ type: 'postgres', installExtensions: true }, 'installExtensions'],
    [{ type: 'postgres', entities: [invalidEntity] }, 'installExtensions'],
    [{ type: 'postgres', extensions: ['citext'] }, 'installExtensions'],
    [{ type: 'aurora-postgres', entities: [invalidEntity] }, 'aurora-postgres'],
  ])
  for (const [value, field] of rejectedOptions) {
    const rejected = next('error reported')
    publish(value)
    const [invalidOptions] = await rejected
    assert.match(String(invalidOptions), new RegExp(field, 'i'))
    assert.equal(ctx.get('typeorm'), initial)
    assert.deepEqual(await initial.query('SELECT 42 AS answer'), [{ answer: 42 }])
    assert.equal(setups, 1)
    assert.equal(cleanups, 0)
  }
  const changed = next('ready')
  publish({ type: 'sqljs', logging: ['error'] })
  await changed
  const updated = ctx.get('typeorm')
  assert.ok(updated?.isInitialized)
  assert.notEqual(updated, initial)
  assert.equal(setups, 2)
  assert.equal(cleanups, 1)
})

function postgresWithFailedSchemaProbe() {
  const closed = /** @type {string[]} */ ([])
  const schemaError = new Error('PostgreSQL connection dropped during schema discovery')
  const closeError = new Error('PostgreSQL pool failed to close')
  class Pool extends EventEmitter {
    #checkedOut = 0

    /** @param {{host: string}} options */
    constructor({ host }) {
      super()
      this.host = host
    }

    /** @param {(error: Error | null, connection: EventEmitter, release: () => void) => void} done */
    connect(done) {
      this.#checkedOut++
      const connection = Object.assign(new EventEmitter(), {
        query: async (/** @type {string} */ sql) => {
          if (this.host.startsWith('unavailable') && sql.includes('current_schema()')) throw schemaError
          return { command: 'SELECT', rowCount: 1, rows: [{
            version: 'PostgreSQL 16.0', current_schema: 'public', current_database: 'orders', answer: 42,
          }] }
        },
      })
      done(null, connection, () => { this.#checkedOut-- })
    }

    /** @param {(error?: Error) => void} done */
    end(done) {
      assert.equal(this.#checkedOut, 0)
      closed.push(this.host)
      done(this.host === 'unavailable-with-close-error' ? closeError : undefined)
    }
  }
  return { driver: { Pool }, closed, schemaError }
}

test('fixed PostgreSQL startup closes a partially initialized pool and preserves the schema probe error', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { driver, closed, schemaError } = postgresWithFailedSchemaProbe()
  for (const host of ['unavailable', 'unavailable-with-close-error']) {
    const provider = ctx.plugin(typeorm, { type: 'postgres', host, driver, installExtensions: false })
    await assert.rejects(provider.await(), error => error instanceof QueryFailedError && error.driverError === schemaError)
    assert.equal(closed.at(-1), host)
    assert.equal(ctx.get('typeorm'), undefined)
    await provider.dispose()
  }

  await ctx.plugin(typeorm, { type: 'postgres', host: 'restored', driver, installExtensions: false }).await()
  assert.deepEqual(await ctx.typeorm.query('SELECT 42 AS answer'), [{
    version: 'PostgreSQL 16.0', current_schema: 'public', current_database: 'orders', answer: 42,
  }])
  await ctx.fiber.dispose()
  assert.deepEqual(closed, ['unavailable', 'unavailable-with-close-error', 'restored'])
})

test('a failed PostgreSQL candidate closes its pool, retains the current source and allows a later switch', {
  timeout: 5_000,
}, async t => {
  const location = { namespace: 'database', paths: [['main']] }
  const options = /** @type {const} */ ({ type: 'postgres', installExtensions: false })
  const { ctx, events, next, publish } = await startConfigCenter(t, location, { main: { ...options, host: 'current' } })
  const { driver, closed, schemaError } = postgresWithFailedSchemaProbe()
  const provider = await ctx.plugin(typeormFromConfig(location), { driver }).await()
  const first = ctx.typeorm
  await ctx.plugin({
    inject: ['typeorm'],
    apply(child) { if (child.typeorm !== first) events.emit('replaced') },
  }).await()

  const reported = next('error reported')
  publish({ ...options, host: 'unavailable' })
  const [failure] = await reported
  assert.ok(failure instanceof QueryFailedError)
  assert.equal(failure.driverError, schemaError)
  assert.equal(ctx.typeorm, first)
  assert.deepEqual(closed, ['unavailable'])
  const [row] = await first.query('SELECT 42 AS answer')
  assert.equal(row.answer, 42)

  const replaced = next('replaced')
  publish({ ...options, host: 'replacement' })
  await replaced
  assert.notEqual(ctx.typeorm, first)
  await provider.dispose()
  assert.deepEqual(closed, ['unavailable', 'current', 'replacement'])
})

test('rejects PostgreSQL candidates that would change native bigint parsing for the active source', {
  timeout: 5_000,
}, async t => {
  const location = { namespace: 'database', paths: [['main']] }
  const options = /** @type {const} */ ({ type: 'postgres', installExtensions: false })
  const { ctx, next, publish } = await startConfigCenter(t, location, {
    main: { ...options, host: 'current', parseInt8: false },
  })
  const { driver, closed } = postgresWithFailedSchemaProbe()
  const writes = /** @type {boolean[]} */ ([])
  const postgres = new class {
    Pool = driver.Pool
    defaults = {
      set parseInt8(/** @type {boolean} */ value) { writes.push(value) },
    }
  }()
  const provider = await ctx.plugin(typeormFromConfig(location), { driver: postgres }).await()
  const first = ctx.typeorm
  assert.deepEqual(writes, [false])

  for (const parseInt8 of [true, false]) {
    const reported = next('error reported')
    publish({ ...options, host: 'unavailable', parseInt8 })
    const [failure] = await reported
    assert.deepEqual(writes, [false])
    assert.match(String(failure), /PostgreSQL.*parseInt8.*restart/i)
    assert.equal(ctx.typeorm, first)
    assert.deepEqual(closed, [])
  }
  await provider.dispose()
  assert.deepEqual(closed, ['current'])
})

test('rejects enabling PostgreSQL useUTC during a switch before it can change the process timezone', {
  timeout: 5_000,
}, async t => {
  const previous = process.env.PGTZ
  t.after(() => {
    if (previous === undefined) delete process.env.PGTZ
    else process.env.PGTZ = previous
  })
  process.env.PGTZ = 'Europe/Paris'
  const location = { namespace: 'database', paths: [['main']] }
  const options = /** @type {const} */ ({ type: 'postgres', installExtensions: false })
  const { ctx, events, next, publish } = await startConfigCenter(t, location, { main: { ...options, host: 'current' } })
  const { driver, closed } = postgresWithFailedSchemaProbe()
  await ctx.plugin(typeormFromConfig(location), { driver }).await()
  const first = ctx.typeorm
  await ctx.plugin({
    inject: ['typeorm'],
    apply(child) { if (child.typeorm !== first) events.emit('replaced') },
  }).await()

  const reported = next('error reported')
  publish({ ...options, host: 'unavailable', useUTC: true })
  const [failure] = await reported
  assert.equal(process.env.PGTZ, 'Europe/Paris')
  assert.match(String(failure), /PostgreSQL.*useUTC.*restart/i)
  assert.equal(ctx.typeorm, first)
  assert.deepEqual(closed, [])

  const replaced = next('replaced')
  publish({ ...options, host: 'replacement', useUTC: false })
  await replaced
  assert.notEqual(ctx.typeorm, first)
  assert.equal(process.env.PGTZ, 'Europe/Paris')
})

test('rejects Oracle useUTC before a candidate can change the process timezone', { timeout: 5_000 }, async t => {
  const previous = process.env.ORA_SDTZ
  t.after(() => {
    if (previous === undefined) delete process.env.ORA_SDTZ
    else process.env.ORA_SDTZ = previous
  })
  process.env.ORA_SDTZ = 'Europe/Paris'
  const location = { namespace: 'database', paths: [['main']] }
  const { ctx, next, publish } = await startConfigCenter(t, location, {
    main: { type: 'postgres', host: 'current', installExtensions: false },
  })
  const { driver } = postgresWithFailedSchemaProbe()
  const unavailable = new Error('Oracle candidate failed to open its pool')
  const createPool = t.mock.fn((/** @type {object} */ _options, /** @type {(error: Error) => void} */ done) => {
    done(unavailable)
  })
  await ctx.plugin(typeormFromConfig(location), { driver: { ...driver, createPool } }).await()
  const current = ctx.typeorm

  const rejected = next('error reported')
  publish({ type: 'oracle', useUTC: true })
  const [failure] = await rejected
  assert.equal(process.env.ORA_SDTZ, 'Europe/Paris')
  assert.match(String(failure), /Oracle.*useUTC.*restart/i)
  assert.equal(createPool.mock.callCount(), 0)
  assert.equal(ctx.typeorm, current)

  const attempted = next('error reported')
  publish({ type: 'oracle', useUTC: false })
  assert.deepEqual(await attempted, [unavailable])
  assert.equal(createPool.mock.callCount(), 1)
  assert.equal(process.env.ORA_SDTZ, 'Europe/Paris')
  assert.equal(ctx.typeorm, current)
})

test('leaves PostgreSQL replication in place when a replacement would open replica pools', {
  timeout: 5_000,
}, async t => {
  const location = { namespace: 'database', paths: [['main']] }
  const initial = /** @type {const} */ ({ type: 'postgres', installExtensions: false })
  const { ctx, events, next, publish } = await startConfigCenter(t, location, {
    main: { ...initial, replication: { master: { host: 'primary' }, slaves: [{ host: 'replica' }] } },
  })
  const opened = /** @type {string[]} */ ([])
  const closed = /** @type {string[]} */ ([])
  // The real TypeORM PostgreSQL driver manages these mock transport pools.
  class Pool extends EventEmitter {
    /** @param {{host: string}} options */
    constructor({ host }) {
      super()
      this.host = host
    }

    /** @param {(error: Error | null, connection?: EventEmitter, release?: () => void) => void} done */
    connect(done) {
      if (this.host === 'unreachable-replica') {
        done(new Error('PostgreSQL replica could not connect'))
        return
      }
      opened.push(this.host)
      const connection = Object.assign(new EventEmitter(), {
        async query() {
          return { command: 'SELECT', rowCount: 1, rows: [{
            version: 'PostgreSQL 16.0', current_schema: 'public', current_database: 'orders', answer: 42,
          }] }
        },
      })
      done(null, connection, () => {})
    }

    /** @param {() => void} done */
    end(done) {
      closed.push(this.host)
      done()
    }
  }

  const provider = await ctx.plugin(typeormFromConfig(location), { driver: { Pool } }).await()
  const first = ctx.get('typeorm')
  assert.ok(first?.isInitialized)
  const initialPools = opened.slice()
  assert.ok(initialPools.includes('replica') && initialPools.includes('primary'))
  await ctx.plugin({
    inject: ['typeorm'],
    apply(child) { if (child.typeorm !== first) events.emit('replaced') },
  }).await()

  const reported = next('error reported')
  publish({ ...initial, replication: {
    master: { host: 'candidate-primary' },
    slaves: [{ host: 'candidate-replica' }, { host: 'unreachable-replica' }],
  } })
  assert.match(String((await reported)[0]), /PostgreSQL.*replication.*restart/i)
  assert.deepEqual(opened, initialPools)
  assert.deepEqual(closed, [])
  assert.equal(ctx.get('typeorm'), first)

  const replaced = next('replaced')
  publish({ ...initial, host: 'replacement' })
  await replaced
  assert.notEqual(ctx.get('typeorm'), first)
  await provider.dispose()
  assert.deepEqual(closed.toSorted(), ['primary', 'replacement', 'replica'])
})

test('keeps a running SQL.js file and its committed writes when online replacement is requested', {
  timeout: 5_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-typeorm-sqljs-'))
  const options = /** @type {const} */ ({
    type: 'sqljs', location: join(directory, 'database.sqlite'), autoSave: true,
  })
  const location = { namespace: 'database', paths: [['main']] }
  const { ctx, events, next, publish } = await startConfigCenter(t, location, { main: options })
  t.after(() => rm(directory, { recursive: true, force: true }))
  const provider = await ctx.plugin(typeormFromConfig(location)).await()
  const source = ctx.get('typeorm')
  assert.ok(source?.isInitialized)
  await source.query('CREATE TABLE notes (name TEXT)')
  await source.query('INSERT INTO notes VALUES (?)', ['seed'])

  let cleanups = 0
  await ctx.plugin({
    inject: ['typeorm'],
    apply(child) {
      if (child.typeorm !== source) {
        events.emit('replaced')
        return
      }
      child.effect(() => async () => {
        await child.typeorm.query('INSERT INTO notes VALUES (?)', ['cleanup'])
        cleanups++
      })
    },
  }).await()

  try {
    for (const autoSave of [true, false]) {
      const result = Promise.race([
        next('error reported'),
        next('replaced').then(() => assert.fail('Replaced a running SQL.js file data source')),
      ])
      publish({ ...options, autoSave, logging: ['error'] })
      assert.match(String((await result)[0]), /SQL\.js.*location.*restart/i)
      assert.equal(ctx.get('typeorm'), source)
      assert.equal(cleanups, 0)
    }

    const replaced = next('replaced')
    publish({ type: 'sqljs', logging: ['error'] })
    await replaced
    const updated = ctx.get('typeorm')
    assert.ok(updated?.isInitialized)
    assert.notEqual(updated, source)
    assert.equal(cleanups, 1)
  } finally {
    await provider.dispose()
  }

  const reopened = await new NativeDataSource(options).initialize()
  try {
    assert.deepEqual(await reopened.query('SELECT name FROM notes ORDER BY name'), [
      { name: 'cleanup' }, { name: 'seed' },
    ])
    assert.equal(cleanups, 1)
  } finally {
    await reopened.destroy()
  }
})

test('keeps the original data source when a SQL.js candidate autosaves through an application callback', {
  timeout: 5_000,
}, async t => {
  const location = { namespace: 'database', paths: [['main']] }
  const { ctx, events, next, publish } = await startConfigCenter(t, location, { main: { type: 'sqljs' } })
  await ctx.plugin(typeormFromConfig(location), { autoSaveCallback() {} }).await()
  const source = ctx.get('typeorm')
  await ctx.plugin({
    inject: ['typeorm'],
    apply(child) { if (child.typeorm !== source) events.emit('replaced') },
  }).await()
  const result = Promise.race([
    next('error reported'),
    next('replaced').then(() => assert.fail('Published a SQL.js candidate with an active autosave callback')),
  ])
  publish({ type: 'sqljs', autoSave: true })
  assert.match(String((await result)[0]), /SQL\.js.*autoSaveCallback.*restart/i)
  assert.equal(ctx.get('typeorm'), source)
})

test('accepts paths that select separate TypeORM option fields', { timeout: 5_000 }, async t => {
  const location = { namespace: 'database', paths: [['type'], ['synchronize']] }
  const { ctx } = await startConfigCenter(t, structuredClone(location), { type: 'sqljs', synchronize: true })
  const provider = typeormFromConfig(location)
  location.namespace = 'another'
  location.paths[0][0] = 'unselected'
  await ctx.plugin(provider).await()
  assert.equal(ctx.get('typeorm')?.options.synchronize, true)
})

test('combines TypeORM config with native options and only switches when effective options change', {
  timeout: 5_000,
}, async t => {
  const location = { namespace: 'database', paths: [['main']] }
  const { ctx, events, next, publish, address } = await startConfigCenter(t, location, {
    main: { logging: false },
  })
  const note = new EntitySchema({
    name: 'LocalNote',
    columns: { id: { type: Number, primary: true } },
  })
  const setups = /** @type {DataSource[]} */ ([])
  ctx.plugin({
    inject: ['typeorm'],
    apply(child) {
      setups.push(child.typeorm)
      events.emit('ready')
    },
  })
  const ready = next('ready')
  void ready.catch(() => {})
  const provider = use(typeormFromConfig(location), {
    type: 'sqljs',
    entities: [note],
    logging: undefined,
    synchronize: false,
  }).mount(ctx)
  await provider.await()
  await ready
  const initial = ctx.get('typeorm')
  assert.ok(initial && initial.hasMetadata(note))
  assert.equal(Object.values(initial.options.entities ?? {})[0], note)
  assert.equal(initial.options.logging, false)

  await ctx.plugin(watchConfig('observedTypeormConfig', {
    address,
    subscriptions: [location],
    parse: snapshot => readConfigValue(snapshot, 'database', ['main']),
  })).await()
  const stopWatching = ctx.get('observedTypeormConfig').onChange(() => events.emit('observed'))
  t.after(stopWatching)
  const errors = /** @type {unknown[]} */ ([])
  events.on('error reported', error => errors.push(error))

  const observed = next('observed')
  const overridden = { type: 42, entities: 'overridden', synchronize: true }
  publish({ ...overridden, logging: false })
  await observed
  await setImmediate()
  assert.equal(ctx.get('typeorm'), initial)
  assert.deepEqual(setups, [initial])
  assert.deepEqual(errors, [])

  const restarted = next('ready')
  publish({ ...overridden, logging: ['error'] })
  await restarted
  const updated = ctx.get('typeorm')
  assert.ok(updated && updated.hasMetadata(note))
  assert.notEqual(updated, initial)
  assert.equal(updated.options.type, 'sqljs')
  assert.equal(updated.options.synchronize, false)
  assert.equal(Object.values(updated.options.entities ?? {})[0], note)
  assert.deepEqual(updated.options.logging, ['error'])
  assert.deepEqual(setups, [initial, updated])

  const reported = next('error reported')
  publish({ logging: ['error'], autoSave: true })
  assert.match(String((await reported)[0]), /location or autoSaveCallback/)
  assert.equal(ctx.get('typeorm'), updated)
  assert.deepEqual(await updated.query('SELECT 1 AS result'), [{ result: 1 }])
  assert.deepEqual(setups, [initial, updated])
})
