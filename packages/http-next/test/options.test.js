import assert from 'node:assert/strict'
import test from 'node:test'
import { httpNext } from '@ainess/http-next'

test('Koa-first routing rejects an API prefix supplied by a JavaScript config', () => {
  assert.throws(() => {
    // @ts-expect-error JavaScript can pass fields disallowed by the option type.
    httpNext({ routing: 'koa-first', apiPrefix: '/api' })
  }, { name: 'TypeError', message: /apiPrefix.*prefix routing/ })
})

test('only accepts an explicit HTTP or HTTPS public origin', () => {
  for (const publicOrigin of ['/', 'ws://example.test', 'https://user@example.test', 'https://example.test/app',
    'https://example.test:0',
    'http://example.test/?a=1', 'http://example.test/#app']) {
    assert.throws(() => httpNext({ routing: 'koa-first', publicOrigin }), /absolute HTTP or HTTPS origin/)
  }
})
