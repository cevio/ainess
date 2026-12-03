import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigCenterServer } from '@ainess/config-center-server'
import { RpcMode, RpcPeer, RpcServer } from '@ainess/rpc'

test('validates local intervals before attempting a cancelled or offline Registry connection', async () => {
  const socket = await RpcServer.listen({ host: '127.0.0.1', port: 0 })
  const registry = socket.address
  await socket.close()

  for (const option of ['heartbeatMs', 'debounceMs', 'rescanIntervalMs']) {
    for (const signal of [undefined, AbortSignal.abort()]) {
      await assert.rejects(ConfigCenterServer.listen({ registry, [option]: 0, signal }), {
        name: 'RangeError', message: `${option} must be an integer from 1 to 2147483647`,
      })
    }
  }
})

test('cancels pending Registry registration and closes the bound port', { timeout: 5000 }, async (t) => {
  const local = { host: '127.0.0.1', port: 0 }
  const events = new EventEmitter()
  const directory = await mkdtemp(join(tmpdir(), 'ainess-config-center-register-'))
  const registry = await RpcServer.listen({
    ...local,
    onPeer(peer) { peer.onClose(() => { events.emit('disconnected') }) },
    methods: [{
      name: 'registry.discovery.register',
      mode: RpcMode.Unary,
      async handle({ data, signal }) {
        events.emit('registering', JSON.parse(new TextDecoder().decode(data)))
        await once(signal, 'abort')
        return new Uint8Array()
      },
    }],
  })

  const controller = new AbortController()
  const registering = once(events, 'registering', { signal: t.signal })
  const startup = ConfigCenterServer.listen({
    ...local, directory, registry: registry.address, signal: controller.signal,
  })
  const outcome = startup.then(() => undefined, (error) => error)
  t.after(async () => {
    controller.abort()
    await registry.close()
    await startup.then((server) => server.close(), () => {})
    await rm(directory, { recursive: true, force: true })
  })

  const [{ host, port, services }] = await registering
  assert.deepEqual(services, ['config-center'])
  const disconnected = once(events, 'disconnected', { signal: AbortSignal.timeout(1500) })
  const reason = new Error('Config center startup cancelled by its host')
  controller.abort(reason)
  const [, error] = await Promise.all([disconnected, outcome])
  assert.equal(error, reason)
  await assert.rejects(async () => {
    const peer = await RpcPeer.connect({ host, port }, { signal: t.signal })
    await peer.close()
  }, { code: 'UNAVAILABLE' })
})
