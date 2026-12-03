import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { readConfigValue, watchConfig } from '@ainess/config-center-client'
import * as compatibility from '@ainess/config-center-client/protocol'
import * as shared from '@ainess/config-center-shared'
import { RpcMode, RpcServer } from '@ainess/rpc'
import { Context } from '@deepseek-ai/cordis'

test('the compatibility subpath exports the shared configuration protocol', () => {
  assert.deepEqual({ ...compatibility }, { ...shared })
})

test('the pooled watch projects subscriptions without parsing its own request bytes', { timeout: 5_000 }, async t => {
  const path = ['limits', 'requests']
  const subscriptions = [{ namespace: 'api', paths: [path, [...path]] }]
  const request = shared.encodeConfigWatchRequest({ subscriptions })
  const requestText = Buffer.from(request).toString('utf8')
  const parseJson = t.mock.method(JSON, 'parse')
  let watches = 0
  const server = await RpcServer.listen({
    host: '127.0.0.1', port: 0,
    methods: [{
      name: shared.configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ data, signal }) {
        watches++
        assert.deepEqual(Buffer.from(data), Buffer.from(request))
        const aborted = once(signal, 'abort')
        yield* shared.configMessageFrames(shared.encodeConfigMessage({
          type: 'snapshot', epoch: 'test', revision: 1,
          configs: [{ namespace: 'api', values: [{ path, value: 42 }] }],
        }))
        await aborted
      },
    }],
  })
  const ctx = new Context()
  try {
    const first = ctx.plugin(watchConfig('first', {
      address: server.address, subscriptions, parse: snapshot => readConfigValue(snapshot, 'api', path),
    }))
    const second = ctx.plugin(watchConfig('second', {
      address: server.address, subscriptions: [{ namespace: 'api', paths: [path] }],
      parse: snapshot => String(readConfigValue(snapshot, 'api', path)),
    }))
    await Promise.all([first.await(), second.await()])
    assert.equal(ctx.get('first').initial, 42)
    assert.equal(ctx.get('second').initial, '42')
    assert.equal(watches, 1)
    assert.equal(parseJson.mock.calls.filter(({ arguments: [text] }) => text === requestText).length, 0)
  } finally {
    parseJson.mock.restore()
    await ctx.fiber.dispose()
    await server.close()
  }
})
