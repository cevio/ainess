import assert from 'node:assert/strict'
import test from 'node:test'
import {
  configMessageFrames, decodeConfigMessages, decodeConfigWatchRequest, encodeConfigMessage,
  encodeConfigWatchRequest, prepareConfigWatchRequest, readConfigValue,
} from '@ainess/config-center-shared'

/** @template T @param {AsyncIterable<T>} source */
async function collect(source) {
  const values = []
  for await (const value of source) values.push(value)
  return values
}

test('combines subscriptions for the same namespace and rejects directory paths', () => {
  const request = {
    subscriptions: [
      { namespace: 'app.local', paths: [['rpc', 'port']] },
      { namespace: 'app.local', paths: [['limits', 'qps'], ['rpc', 'port']] },
      { namespace: 'shared', paths: [['flags']] },
    ],
  }
  assert.deepEqual(decodeConfigWatchRequest(encodeConfigWatchRequest(request)), {
    subscriptions: [
      { namespace: 'app.local', paths: [['rpc', 'port'], ['limits', 'qps']] },
      { namespace: 'shared', paths: [['flags']] },
    ],
  })
  assert.throws(() => decodeConfigWatchRequest(Buffer.from(
    '{"subscriptions":[{"namespace":"../app","paths":[["port"]]}]}',
  )), /namespace/)
})

test('rejects sparse JavaScript paths before opening a watch', () => {
  const path = ['limits']
  path.length = 2
  assert.throws(() => encodeConfigWatchRequest({ subscriptions: [{ namespace: 'app', paths: [path] }] }),
    /string segments/)
})

test('prepares the validated subscriptions and matching request bytes together', () => {
  const path = ['limits']
  const request = { subscriptions: [
    { namespace: 'app', paths: [['rpc', 'port']] },
    { namespace: 'app', paths: [['rpc', 'port'], path] },
  ] }
  const prepared = prepareConfigWatchRequest(request)
  assert.deepEqual(prepared.bytes, encodeConfigWatchRequest(request))
  path[0] = 'changed'
  assert.deepEqual(prepared.subscriptions, [{ namespace: 'app', paths: [['rpc', 'port'], ['limits']] }])
  assert.deepEqual(decodeConfigWatchRequest(prepared.bytes).subscriptions, prepared.subscriptions)
})

test('reassembles a Unicode snapshot spanning multiple RPC frames', async () => {
  /** @type {import('@ainess/config-center-shared').ConfigSnapshot} */
  const snapshot = {
    type: 'snapshot', epoch: 'test', revision: 12,
    configs: [{ namespace: 'app', values: [{ path: ['text'], value: '值'.repeat(40_000) }] }],
  }
  const frames = [...configMessageFrames(encodeConfigMessage(snapshot))]
  assert.ok(frames.length > 1)
  async function* source() { yield* frames }
  assert.deepEqual(await collect(decodeConfigMessages(source())), [snapshot])
  async function* truncated() { yield frames[0] }
  await assert.rejects(collect(decodeConfigMessages(truncated())), /Incomplete/)
})

test('reads selected values by namespace and keeps null distinct from missing paths', () => {
  /** @type {import('@ainess/config-center-shared').ConfigSnapshot} */
  const snapshot = {
    type: 'snapshot', epoch: 'test', revision: 12,
    configs: [
      { namespace: 'billing', values: [{ path: ['limits'], value: { qps: 120, region: null, hosts: ['one'] } }] },
      { namespace: 'shared', values: [{ path: ['limits', 'qps'], value: 200 }] },
    ],
  }
  assert.equal(readConfigValue(snapshot, 'billing', ['limits', 'qps']), 120)
  assert.equal(readConfigValue(snapshot, 'shared', ['limits', 'qps']), 200)
  assert.equal(readConfigValue(snapshot, 'billing', ['limits', 'region']), null)
  assert.equal(readConfigValue(snapshot, 'billing', ['limits', 'hosts', '0']), 'one')
  assert.equal(readConfigValue(snapshot, 'billing', ['limits', 'hosts', 'length']), undefined)
  assert.equal(readConfigValue(snapshot, 'billing', ['limits', 'toString']), undefined)
})
