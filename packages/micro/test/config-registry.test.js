import assert from 'node:assert/strict'
import test from 'node:test'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { stableRegistryClient } from '../dist/config-registry.js'

test('a captured discovery capability follows the active Registry connection', { timeout: 5_000 }, async t => {
  const local = { host: '127.0.0.1', port: 0 }
  const address = { host: '127.0.0.1', port: 8080 }
  const first = await RegistryServer.listen(local)
  t.after(() => first.close())
  const second = await RegistryServer.listen(local)
  t.after(() => second.close())
  const firstClient = await RegistryClient.connect(first.address)
  t.after(() => firstClient.close())
  const secondClient = await RegistryClient.connect(second.address)
  t.after(() => secondClient.close())
  let active = firstClient
  const view = stableRegistryClient(() => active)
  const { discovery } = view
  const pick = discovery.pick
  assert.ok(view instanceof RegistryClient)
  await firstClient.discovery.register({ ...address, services: ['before'] })
  assert.deepEqual(await pick({ service: 'before' }), address)

  active = secondClient
  await firstClient.close()
  assert.equal(view.state, 'ready')
  assert.equal(view.localAddress, secondClient.localAddress)
  assert.equal(await pick({ service: 'before' }), null)
  await discovery.register({ ...address, services: ['after'] })
  assert.deepEqual(await secondClient.discovery.list({ service: 'after' }), [address])
  await discovery.unregister({ ...address, services: ['after'] })
  assert.equal(await pick({ service: 'after' }), null)
  await view.close()
  assert.equal(secondClient.state, 'closed')
})
