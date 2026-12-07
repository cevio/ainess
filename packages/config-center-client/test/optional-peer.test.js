import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'

test('reads configuration options from the package without its optional Cordis peer', async () => {
  register('data:text/javascript,' + encodeURIComponent(`
    export function resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/cordis') {
        throw Object.assign(new Error('Cordis is not installed'), { code: 'ERR_MODULE_NOT_FOUND' })
      }
      return next(specifier, context)
    }
  `))
  const { readConfigOptions, readConfigValue } = await import('@ainess/config-center-client')
  const snapshot = /** @type {import('@ainess/config-center-client').ConfigSnapshot} */ ({
    type: 'snapshot', epoch: 'test', revision: 0,
    configs: [{ namespace: 'store', values: [{ path: ['database'], value: { port: 5432 } }] }],
  })
  assert.equal(readConfigValue(snapshot, 'store', ['database', 'port']), 5432)
  assert.deepEqual(readConfigOptions(snapshot, { namespace: 'store', paths: [['database']] }), { port: 5432 })
})
