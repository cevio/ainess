import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { configCenter, readConfigValue, subscribeConfig } from '@ainess/config-center-client'
import { configMessageFrames, configWatchMethod, encodeConfigMessage } from '@ainess/config-center-client/protocol'
import { defineApp, defineService, use } from '@ainess/framework'
import { RpcMode, RpcServer } from '@ainess/rpc'

const local = { host: '127.0.0.1', port: 0 }

test('starts a directory service with its first valid configuration and closes its watch after entry drain', {
  timeout: 5_000,
}, async t => {
  const events = new EventEmitter()
  const initial = once(events, 'initial')
  const update = once(events, 'update')
  const watchOpened = once(events, 'opened', { signal: t.signal })
  const watchClosed = once(events, 'closed', { signal: t.signal })
  const server = await RpcServer.listen({
    ...local,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        const closed = once(signal, 'abort')
        events.emit('opened')
        try {
          await Promise.race([initial, closed])
          if (signal.aborted) return
          yield* configMessageFrames(encodeConfigMessage({
            type: 'snapshot', epoch: 'test', revision: 0,
            configs: [{ namespace: 'audit', values: [{ path: ['enabled'], value: true }] }],
          }))
          await Promise.race([update, closed])
          if (signal.aborted) return
          yield* configMessageFrames(encodeConfigMessage({
            type: 'delta', epoch: 'test', revision: 1, namespace: 'audit',
            changes: [{ op: 'set', path: ['enabled'], value: false }],
          }))
          await closed
        } finally {
          events.emit('closed')
        }
      },
    }],
  })
  const services = await mkdtemp(join(tmpdir(), 'ainess-configured-service-'))
  const started = t.mock.fn()
  const drained = t.mock.fn()
  const framework = new URL('../../framework/dist/index.js', import.meta.url).href
  const client = new URL('../../config-center-client/dist/index.js', import.meta.url).href
  await writeFile(join(services, 'audit-policy.service.mjs'), `
import { defineService } from '${framework}'
import { readConfigValue, subscribeConfig } from '${client}'
export default defineService('auditPolicy', subscribeConfig({
  inject: ['monitor'],
  subscriptions: [{ namespace: 'audit', paths: [['enabled']] }],
  parse(snapshot) {
    const enabled = readConfigValue(snapshot, 'audit', ['enabled'])
    if (typeof enabled !== 'boolean') throw new TypeError('audit.enabled must be a boolean')
    return { enabled }
  },
  setup(ctx, { config }) {
    ctx.monitor.started(config.initial.enabled)
    ctx.effect(() => config.onChange(value => ctx.monitor.events.emit('updated', value)))
    return { shouldRecord: () => config.latest().enabled }
  },
}))
`)
  const starting = defineApp({
    services,
    plugins: [
      use(configCenter({ address: server.address })),
      use(ctx => { ctx.provide('monitor', { started, events }) }),
    ],
    entries: [
      use({
        inject: ['auditPolicy'],
        /** @param {import('@deepseek-ai/cordis').Context} ctx */
        apply(ctx) {
          assert.equal(ctx.get('auditPolicy')?.shouldRecord(), true)
          ctx.effect(() => () => { drained(ctx.get('auditPolicy')?.shouldRecord()) })
        },
      }),
    ],
  }).start({ signal: t.signal })
  t.after(async () => {
    events.emit('initial')
    events.emit('update')
    await starting.then(app => app.stop(), () => {})
    await server.close()
    await rm(services, { recursive: true, force: true })
  })
  await watchOpened
  assert.equal(started.mock.callCount(), 0)
  events.emit('initial')
  const app = await starting
  assert.deepEqual(started.mock.calls[0].arguments, [true])

  const updated = once(events, 'updated', { signal: t.signal })
  events.emit('update')
  assert.deepEqual(await updated, [{ enabled: false }])
  assert.equal(app.ctx.get('auditPolicy')?.shouldRecord(), false)
  assert.equal(started.mock.callCount(), 1)

  await app.stop()
  await watchClosed
  assert.deepEqual(drained.mock.calls[0].arguments, [false])
  assert.equal(app.ctx.get('auditPolicy'), undefined)
})

test('cancels a service subscription while waiting for its first snapshot', { timeout: 5_000 }, async t => {
  const events = new EventEmitter()
  const opening = once(events, 'opened', { signal: t.signal })
  const closed = once(events, 'closed', { signal: t.signal })
  const server = await RpcServer.listen({
    ...local,
    methods: [{
      name: configWatchMethod,
      mode: RpcMode.ServerStream,
      async *handle({ signal }) {
        const cancelled = once(signal, 'abort')
        events.emit('opened')
        await cancelled
        events.emit('closed')
      },
    }],
  })
  const abort = new AbortController()
  const pending = defineService('pending', subscribeConfig({
    subscriptions: [{ namespace: 'audit', paths: [['enabled']] }],
    parse: snapshot => readConfigValue(snapshot, 'audit', ['enabled']),
    setup() { assert.fail('A cancelled view cannot start the service') },
  }))
  const starting = defineApp({
    services: false,
    plugins: [use(configCenter({ address: server.address })), pending],
    entries: [use(() => assert.fail('Entries require the service to start'))],
  }).start({ signal: abort.signal })
  t.after(async () => {
    abort.abort()
    await starting.then(app => app.stop(), () => {})
    await server.close()
  })
  await opening
  const reason = new Error('cancelled while waiting for configuration')
  const cancelled = assert.rejects(starting, error => error === reason)
  abort.abort(reason)
  await Promise.all([cancelled, closed])
})
