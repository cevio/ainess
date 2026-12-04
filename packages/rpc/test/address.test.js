import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareRpcDialAddress, rpcAddressKey } from '@ainess/rpc'

test('dial addresses preserve the host and require a nonzero TCP port', () => {
  assert.deepEqual(prepareRpcDialAddress({ host: '::1', port: 1 }), { host: '::1', port: 1 })
  assert.deepEqual(prepareRpcDialAddress({ host: 'localhost', port: 65_535 }), { host: 'localhost', port: 65_535 })
  for (const address of [
    null,
    { host: 'localhost', port: 0 },
    { host: 'localhost', port: 65_536 },
    { host: 'localhost', port: 1.5 },
    { host: 'localhost', port: '443' },
    { host: ' ', port: 443 },
  ]) {
    assert.throws(() => prepareRpcDialAddress(address), TypeError)
  }
  const address = { host: 'Example.COM', port: 443 }
  assert.equal(rpcAddressKey(address), '["Example.COM",443]')
  assert.notEqual(rpcAddressKey(address), rpcAddressKey({ ...address, host: 'example.com' }))
})

test('preparing a dial target captures its fields once and returns a reusable read-only address', () => {
  let reads = 0
  const address = { get host() { reads++; return 'localhost' }, port: 8080 }
  const target = prepareRpcDialAddress(address)
  address.port = 9090
  assert.equal(reads, 1)
  assert.deepEqual(target, { host: 'localhost', port: 8080 })
  assert.ok(Object.isFrozen(target))
  assert.equal(prepareRpcDialAddress(target), target)
})
