import assert from 'node:assert/strict'
import { Server } from 'node:http'
import test from 'node:test'
import { websocket, websocketListener } from '@ainess/websocket'
import { defineApp, use } from '../dist/index.js'

test('loads the WebSocket route and owns its standalone listener', async (t) => {
  const listen = t.mock.method(Server.prototype, 'listen',
    /** @this {Server} @param {import('node:net').ListenOptions} options */
    function (options) {
      const { host, port } = options
      assert.deepEqual({ host, port }, { host: '127.0.0.1', port: 3002 })
      assert.equal(this.listenerCount('upgrade'), 1)
      queueMicrotask(() => this.emit('listening'))
      return this
    },
  )
  const close = t.mock.method(Server.prototype, 'close',
    /** @this {Server} @param {(error?: Error) => void} callback */
    function (callback) {
      callback()
      return this
    },
  )

  const running = await defineApp({
    plugins: {
      websocket: use(websocket, {
        routes: { directory: new URL('./fixtures/ws/', import.meta.url), prefix: '/ws' },
      }),
    },
    entries: { websocket: use(websocketListener, { host: '127.0.0.1', port: 3002 }) },
  }).start()
  t.after(() => running.stop())

  assert.equal(listen.mock.callCount(), 1)
  assert.throws(() => running.ctx.websocket.route('/ws/echo', {}), /already registered/)
  await running.stop()
  assert.equal(close.mock.callCount(), 1)
})
