import assert from 'node:assert/strict'
import test from 'node:test'
import { isRpcDialAddress, rpcAddressKey } from '@ainess/rpc'

test('dial addresses preserve the host and require a nonzero TCP port', () => {
  assert.equal(isRpcDialAddress({ host: '::1', port: 1 }), true)
  assert.equal(isRpcDialAddress({ host: 'localhost', port: 65_535 }), true)
  for (const address of [
    null,
    { host: 'localhost', port: 0 },
    { host: 'localhost', port: 65_536 },
    { host: 'localhost', port: 1.5 },
    { host: 'localhost', port: '443' },
    { host: ' ', port: 443 },
  ]) {
    assert.equal(isRpcDialAddress(address), false)
  }
  const address = { host: 'Example.COM', port: 443 }
  assert.equal(rpcAddressKey(address), '["Example.COM",443]')
  assert.notEqual(rpcAddressKey(address), rpcAddressKey({ ...address, host: 'example.com' }))
})
