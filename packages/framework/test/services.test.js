import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { defineApp, defineService, use } from '../dist/index.js'

const framework = new URL('../dist/index.js', import.meta.url).href
const exec = promisify(execFile)

function gate() {
  let release = () => {}
  const promise = new Promise(resolve => { release = () => resolve(undefined) })
  return { promise, release }
}

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-services-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('discovers the default src/services directory and uses native imports', async t => {
  const root = await temporaryDirectory(t)
  const directory = join(root, 'src/services/nested')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'clock.service.mts'), `
import { defineService } from '${framework}'
export default defineService('clock', { setup() { return { now: (): number => 42 } } })
`)
  await writeFile(join(directory, 'ignored.mjs'), 'throw new Error("Only service modules should be imported")')
  await exec(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
import assert from 'node:assert/strict'
import { defineApp } from '${framework}'
const running = await defineApp({}).start()
assert.equal(running.ctx.clock.now(), 42)
await running.stop()
assert.equal(running.ctx.get('clock'), undefined)
const disabled = await defineApp({ services: false }).start()
assert.equal(disabled.ctx.get('clock'), undefined)
await disabled.stop()
`], { cwd: root })
})

test('starts discovered services and a plugin array as one group, then drains entries first', {
  timeout: 5_000,
}, async t => {
  const directory = await temporaryDirectory(t)
  await writeFile(join(directory, 'catalog.service.mjs'), `
import { defineService } from '${framework}'
export default defineService('catalog', {
  inject: ['store'],
  async setup(ctx) {
    ctx.store.entered()
    await ctx.store.ready
    ctx.effect(() => () => { ctx.store.trace.push('catalog stopped') })
    return { list: () => ctx.store.items }
  },
})
`)
  const { promise: ready, release } = gate()
  const settingUp = gate()
  const trace = /** @type {string[]} */ ([])
  const entered = t.mock.fn()
  const starting = defineApp({
    services: pathToFileURL(directory),
    plugins: [
      use({
        inject: ['catalog'],
        /** @param {Context} ctx */
        apply(ctx) { assert.deepEqual(ctx.get('catalog').list(), ['book']) },
      }),
      use(ctx => {
        ctx.effect(() => () => { trace.push('store stopped') })
        ctx.provide('store', { ready, items: ['book'], trace, entered: settingUp.release })
      }),
    ],
    entries: [
      use({
        inject: ['catalog'],
        /** @param {Context} ctx */
        apply(ctx) {
          entered()
          ctx.effect(() => async () => {
            await Promise.resolve()
            assert.deepEqual(ctx.get('catalog').list(), ['book'])
            trace.push('entry stopped')
          })
        },
      }),
    ],
  }).start()
  t.after(async () => {
    release()
    await starting.then(running => running.stop(), () => {})
  })
  await settingUp.promise
  assert.equal(entered.mock.callCount(), 0)
  release()
  const running = await starting
  assert.equal(entered.mock.callCount(), 1)
  await running.stop()
  assert.deepEqual(trace, ['entry stopped', 'catalog stopped', 'store stopped'])
})

test('reports invalid directories and duplicate service definitions before mounting', async t => {
  const directory = await temporaryDirectory(t)
  await assert.rejects(defineApp({ services: join(directory, 'missing') }).start(), /ENOENT/)
  for (const name of ['first', 'second']) {
    await writeFile(join(directory, `${name}.service.mjs`), `
import { defineService } from '${framework}'
export default defineService('same', { setup() { throw new Error('unexpected setup') } })
`)
  }
  await assert.rejects(defineApp({ services: directory }).start(), /same.*first\.service\.mjs.*second\.service\.mjs/)
  assert.throws(() => defineApp({ services: new URL('https://example.org/services/') }), {
    code: 'ERR_INVALID_URL_SCHEME',
  })
})

test('cancels a module load when startup times out', { timeout: 5_000 }, async t => {
  const directory = await temporaryDirectory(t)
  await writeFile(join(directory, 'blocked.service.mjs'), 'await new Promise(() => {})\nexport default null')
  await assert.rejects(defineApp({ services: directory, startupTimeoutMs: 50 }).start(), /startup timed out/)
})

test('cancels service setup before rolling back and cleans owned effects', { timeout: 5_000 }, async t => {
  const { promise: entered, release } = gate()
  const controller = new AbortController()
  const cleanup = t.mock.fn()
  const service = defineService('pendingService', {
    async setup(ctx, { signal }) {
      ctx.effect(() => () => { cleanup() })
      release()
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      return {}
    },
  })
  const starting = defineApp({ services: false, plugins: [service] }).start({ signal: controller.signal })
  t.after(async () => {
    controller.abort()
    await starting.then(app => app.stop(), () => {})
  })
  await entered
  const reason = new Error('cancelled by caller')
  const cancelled = assert.rejects(starting, error => error === reason)
  controller.abort(reason)
  await cancelled
  assert.equal(cleanup.mock.callCount(), 1)
})

test('releases an in-flight service activation when an injected provider is withdrawn', { timeout: 5_000 }, async t => {
  const root = new Context()
  const provided = root.plugin(ctx => { ctx.provide('serviceDependency', {}) })
  await provided.await()
  const { promise: loading, release } = gate()
  const cleanup = t.mock.fn()
  /** @type {AbortSignal | undefined} */
  let startupSignal
  const service = defineService('waitingService', {
    inject: ['serviceDependency'],
    async setup(ctx, { signal }) {
      startupSignal = signal
      ctx.effect(() => () => { cleanup() })
      release()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      return { ready: true }
    },
  }).mount(root)
  t.after(() => root.fiber.dispose())
  await loading
  await provided.dispose()
  await service.await()
  assert.equal(startupSignal?.aborted, true)
  assert.equal(cleanup.mock.callCount(), 1)
  assert.equal(root.get('waitingService'), undefined)
})
