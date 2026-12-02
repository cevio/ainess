import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

test('concurrent Server Components can use private request context without including it in development Flight', async () => {
  const execute = promisify(execFile)
  const { stdout } = await execute(process.execPath, ['--conditions=react-server', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { setTimeout } from 'node:timers/promises'
    import { createElement } from 'react'
    import { getRscRenderContext, renderRscFlight } from '@ainess/rsc/flight/server'

    assert.equal(getRscRenderContext(), undefined)
    const labels = ['alpha', 'beta']
    const observed = new Map()
    async function Entry({ label }) {
      const before = getRscRenderContext()
      await setTimeout(10)
      assert.equal(getRscRenderContext(), before)
      assert.ok(before.signal instanceof AbortSignal)
      observed.set(label, before.context)
      return createElement('p', null, label)
    }

    for (const [index, captured] of (await Promise.all(labels.map(async label => {
      const pieces = []
      const context = 'private-marker-' + label
      const options = { moduleId: 'sample', buildId: 'first', context, signal: new AbortController().signal }
      for await (const chunk of renderRscFlight(createElement(Entry, { label }), options)) pieces.push(chunk)
      return Buffer.concat(pieces).toString('utf8')
    }))).entries()) {
      assert.ok(captured.includes(labels[index]))
      assert.ok(!captured.includes('private-marker-'))
      assert.equal(observed.get(labels[index]), 'private-marker-' + labels[index])
    }
    assert.equal(getRscRenderContext(), undefined)
    console.log('isolated request contexts')
  `], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, NODE_ENV: 'development' },
  })
  assert.match(stdout, /isolated request contexts/)
})
