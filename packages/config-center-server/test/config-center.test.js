import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { configWatchMethod, decodeConfigMessages, encodeConfigWatchRequest } from '@ainess/config-center-client/protocol'
import { ConfigCenterServer } from '@ainess/config-center-server'
import { RegistryServer } from '@ainess/registry-server'
import { RpcPeer } from '@ainess/rpc'

const local = { host: '127.0.0.1', port: 0 }

/**
 * @param {import('node:test').TestContext} t
 * @param {Omit<import('@ainess/config-center-server').ConfigCenterServerOptions, 'registry'>} options
 */
async function listen(t, options) {
  const registry = await RegistryServer.listen(local)
  /** @type {ConfigCenterServer | undefined} */
  let server
  t.after(async () => {
    await server?.close()
    await registry.close()
  })
  server = await ConfigCenterServer.listen({ ...local, ...options, registry: registry.address })
  return server
}

/** @param {string} directory @param {string} namespace @param {string} yaml */
async function publish(directory, namespace, yaml) {
  const temporary = join(directory, namespace + '.tmp')
  await writeFile(temporary, yaml)
  await rename(temporary, join(directory, namespace + '.config.yaml'))
}

/**
 * @param {RpcPeer} peer
 * @param {readonly import('@ainess/config-center-client/protocol').ConfigSubscription[]} subscriptions
 */
function subscribe(peer, subscriptions) {
  return decodeConfigMessages(peer.stream(configWatchMethod, encodeConfigWatchRequest({ subscriptions })))
}

/** @param {ReturnType<typeof subscribe>} watch */
async function receive(watch) {
  for await (const message of { [Symbol.asyncIterator]: () => ({ next: () => watch.next() }) }) {
    if (message.type !== 'heartbeat') return message
  }
  throw new Error('Configuration subscription ended')
}

test('pushes a multi-file snapshot and sends only changed selections to each subscriber', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-center-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await publish(directory, 'billing', 'a: { b: { c: 1, d: ["66"] } }\nrpc: { port: 4100 }\n')
  await publish(directory, 'shared', 'limits: { qps: 120, region: null }\n')
  const server = await listen(t, { directory })
  const first = await RpcPeer.connect(server.address)
  const second = await RpcPeer.connect(server.address)
  t.after(() => Promise.all([first.close(), second.close()]).then(() => {}))
  const tree = subscribe(first, [
    { namespace: 'billing', paths: [['a', 'b']] },
    { namespace: 'shared', paths: [['limits', 'qps'], ['limits', 'region'], ['missing']] },
  ])
  const port = subscribe(second, [{ namespace: 'billing', paths: [['rpc', 'port']] }])

  const snapshot = await receive(tree)
  assert.equal(snapshot.type, 'snapshot')
  assert.deepEqual(snapshot.configs, [
    { namespace: 'billing', values: [{ path: ['a', 'b'], value: { c: 1, d: ['66'] } }] },
    { namespace: 'shared', values: [
      { path: ['limits', 'qps'], value: 120 },
      { path: ['limits', 'region'], value: null },
    ] },
  ])
  assert.equal((await receive(port)).type, 'snapshot')

  await publish(directory, 'billing', 'a: { b: { c: 2, d: ["77", "66"] } }\nrpc: { port: 4100 }\n')
  const updated = await receive(tree)
  assert.equal(updated.type, 'delta')
  assert.equal(updated.epoch, snapshot.epoch)
  assert.ok(updated.revision > snapshot.revision)
  assert.deepEqual(updated.changes, [{ op: 'set', path: ['a', 'b'], value: { c: 2, d: ['77', '66'] } }])

  await publish(directory, 'billing', 'rpc: { port: 4200 }\n')
  const removed = await receive(tree)
  const changedPort = await receive(port)
  assert.equal(removed.type, 'delta')
  assert.equal(changedPort.type, 'delta')
  assert.equal(removed.revision, changedPort.revision)
  assert.deepEqual(removed.changes, [{ op: 'delete', path: ['a', 'b'] }])
  assert.deepEqual(changedPort.changes, [{ op: 'set', path: ['rpc', 'port'], value: 4200 }])

  await unlink(join(directory, 'shared.config.yaml'))
  const removedFile = await receive(tree)
  assert.equal(removedFile.type, 'delta')
  assert.equal(removedFile.namespace, 'shared')
  assert.deepEqual(removedFile.changes, [
    { op: 'delete', path: ['limits', 'qps'] },
    { op: 'delete', path: ['limits', 'region'] },
  ])
  await assert.rejects(first.request('config.set', Buffer.from('{}')), { code: 'NOT_FOUND' })
})

test('encodes equal delta projections once per revision across separate watch connections', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-center-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await publish(directory, 'catalog', 'settings: { enabled: true }\nlimit: 1\n')
  const server = await listen(t, { directory, debounceMs: 20 })
  const peers = await Promise.all(Array.from({ length: 3 }, () => RpcPeer.connect(server.address)))
  t.after(async () => { await Promise.all(peers.map(peer => peer.close())) })

  const first = subscribe(peers[0], [{ namespace: 'catalog', paths: [['settings'], ['limit']] }])
  const snapshot = await receive(first)
  assert.equal(snapshot.type, 'snapshot')
  assert.deepEqual(snapshot.configs[0].values.map(({ path }) => path), [['settings'], ['limit']])
  const slow = subscribe(peers[1], [{ namespace: 'catalog', paths: [['limit'], ['settings']] }])
  const reordered = await receive(slow)
  assert.equal(reordered.type, 'snapshot')
  assert.deepEqual(reordered.configs[0].values.map(({ path }) => path), [['limit'], ['settings']])
  const distinct = subscribe(peers[2], [{ namespace: 'catalog', paths: [['limit']] }])
  assert.equal((await receive(distinct)).type, 'snapshot')

  const stringify = t.mock.method(JSON, 'stringify')
  const delivered = []
  for (const limit of [2, 3]) {
    const enabled = limit === 3
    await publish(directory, 'catalog', `settings: { enabled: ${enabled} }\nlimit: ${limit}\n`)
    const [full, partial] = await Promise.all([receive(first), receive(distinct)])
    assert.equal(full.type, 'delta')
    assert.equal(partial.type, 'delta')
    assert.equal(partial.revision, full.revision)
    assert.deepEqual(full.changes, [
      { op: 'set', path: ['settings'], value: { enabled } },
      { op: 'set', path: ['limit'], value: limit },
    ])
    assert.deepEqual(partial.changes, full.changes.slice(1))
    delivered.push(full)
  }
  for (const full of delivered) assert.deepEqual(await receive(slow), full)
  stringify.mock.restore()

  for (const { revision } of delivered) {
    const calls = stringify.mock.calls.filter(({ arguments: [value] }) =>
      value?.type === 'delta' && value.namespace === 'catalog' && value.revision === revision)
    assert.equal(calls.length, 2, `delta encodings at revision ${revision}`)
  }
})

test('retires the old namespace when only the configuration filename case changes', { timeout: 2500 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-center-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await publish(directory, 'billing', 'port: 4100\n')
  const server = await listen(t, { directory, debounceMs: 20, rescanIntervalMs: 60_000 })
  const peer = await RpcPeer.connect(server.address)
  t.after(() => peer.close())
  const lower = { namespace: 'billing', paths: [['port']] }
  const upper = { namespace: 'Billing', paths: [['port']] }
  const oldWatch = subscribe(peer, [lower])
  const newWatch = subscribe(peer, [upper])
  const before = await receive(oldWatch)
  assert.equal(before.type, 'snapshot')
  assert.deepEqual(before.configs, [{ namespace: 'billing', values: [{ path: ['port'], value: 4100 }] }])
  const missing = await receive(newWatch)
  assert.equal(missing.type, 'snapshot')
  assert.deepEqual(missing.configs, [{ namespace: 'Billing', values: [] }])

  await rename(join(directory, 'billing.config.yaml'), join(directory, 'Billing.config.yaml'))
  const [deleted, added] = await Promise.all([receive(oldWatch), receive(newWatch)])
  assert.equal(deleted.type, 'delta')
  assert.equal(added.type, 'delta')
  assert.deepEqual(deleted.changes, [{ op: 'delete', path: ['port'] }])
  assert.deepEqual(added.changes, [{ op: 'set', path: ['port'], value: 4100 }])

  await publish(directory, 'Billing', 'port: 4200\n')
  const updated = await receive(newWatch)
  assert.equal(updated.type, 'delta')
  assert.deepEqual(updated.changes, [{ op: 'set', path: ['port'], value: 4200 }])
  const current = await receive(subscribe(peer, [lower, upper]))
  assert.equal(current.type, 'snapshot')
  assert.deepEqual(current.configs, [
    { namespace: 'billing', values: [] },
    { namespace: 'Billing', values: [{ path: ['port'], value: 4200 }] },
  ])
})

test('retains the last valid value when a YAML edit fails and recovers after a valid save', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-center-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await publish(directory, 'app', 'port: 4100\n')
  const errors = new EventEmitter()
  const server = await listen(t, {
    directory,
    async onError(error) {
      errors.emit('failure', error)
      throw new Error('The diagnostic observer failed')
    },
  })
  const peer = await RpcPeer.connect(server.address)
  t.after(() => peer.close())
  const subscriptions = [{ namespace: 'app', paths: [['port']] }]
  const watch = subscribe(peer, subscriptions)
  const before = await receive(watch)
  assert.equal(before.type, 'snapshot')
  const failure = once(errors, 'failure')
  await publish(directory, 'app', 'port: [broken\n')
  assert.match((await failure)[0].message, /app/)
  const after = await receive(subscribe(peer, subscriptions))
  assert.deepEqual(after, before)
  await publish(directory, 'app', 'port: null\n')
  const recovered = await receive(watch)
  assert.equal(recovered.type, 'delta')
  assert.deepEqual(recovered.changes, [{ op: 'set', path: ['port'], value: null }])
})

test('reports unrelated delta encoding failures through the file error observer', { timeout: 2_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-delta-error-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await publish(directory, 'app', 'port: 4100\n')
  const events = new EventEmitter()
  const server = await listen(t, { directory, onError: error => { events.emit('failure', error) } })
  const peer = await RpcPeer.connect(server.address)
  t.after(() => peer.close())
  const watch = subscribe(peer, [{ namespace: 'app', paths: [['port']] }])
  assert.equal((await receive(watch)).type, 'snapshot')

  const cause = new Error('encoding interrupted')
  const stringify = JSON.stringify
  t.mock.method(JSON, 'stringify', (/** @type {unknown} */ value) => {
    if (typeof value === 'object' && value !== null && 'type' in value && value.type === 'delta') throw cause
    return stringify(value)
  })
  const failure = once(events, 'failure', { signal: AbortSignal.timeout(1_000) })
  await publish(directory, 'app', 'port: 4200\n')
  assert.equal((await failure)[0].cause, cause)
})

test('reconciles a file deletion after its first delta cannot be committed', { timeout: 2_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-deletion-error-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await publish(directory, 'app', 'port: 4100\n')
  const errors = new EventEmitter()
  const server = await listen(t, {
    directory, debounceMs: 10, rescanIntervalMs: 40, onError: error => { errors.emit('failure', error) },
  })
  const peer = await RpcPeer.connect(server.address)
  t.after(() => peer.close())
  const watch = subscribe(peer, [{ namespace: 'app', paths: [['port']] }])
  const snapshot = await receive(watch)
  assert.equal(snapshot.type, 'snapshot')

  const cause = new Error('one interrupted encoding')
  const stringify = JSON.stringify
  const mock = t.mock.method(JSON, 'stringify', (/** @type {unknown} */ value) => {
    if (typeof value === 'object' && value !== null && 'type' in value && value.type === 'delta') {
      mock.mock.restore()
      throw cause
    }
    return stringify(value)
  })
  const failure = once(errors, 'failure', { signal: t.signal })
  await unlink(join(directory, 'app.config.yaml'))
  assert.equal((await failure)[0].cause, cause)
  const delta = await receive(watch)
  assert.equal(delta.type, 'delta')
  assert.equal(delta.revision, snapshot.revision + 1)
  assert.deepEqual(delta.changes, [{ op: 'delete', path: ['port'] }])
})
