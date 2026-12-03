import assert from 'node:assert/strict'
import { once } from 'node:events'
import files, { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { renderPage, rscClient } from '@ainess/rsc-client'
import { buildWeb } from '../../rsc-site-build/dist/index.js'
import { Context } from '@deepseek-ai/cordis'
import { createElement } from 'react'

test('exports a Cordis plugin named rsc-client', () => {
  assert.equal(rscClient({ directory: './release' }).name, 'rsc-client')
})

test('rejects empty Controller injection slots before creating a Cordis plugin', () => {
  assert.throws(() => rscClient({ directory: './release', inject: new Array(1) }), TypeError)
})

test('rejects a Controller which did not go through the website build', async () => {
  const request = /** @type {Parameters<typeof renderPage>[0]} */ ({})
  await assert.rejects(renderPage(request, createElement('main')), /buildWeb/)
})

test('rejects an invalid website manifest before installing Controller routes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-web-manifest-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'web-manifest.json'), JSON.stringify({ version: 0 }))
  const app = defineApp({ plugins: { http: use(http), site: use(rscClient({ directory })) } })
  await assert.rejects(app.start(), error => error instanceof Error &&
    error.cause instanceof TypeError && /web manifest/.test(error.cause.message))
})

/** @param {import('node:test').TestContext} t @param {Record<string, string>} publicFiles */
async function publishShop(t, publicFiles = {}) {
  const sandbox = await mkdtemp(join(tmpdir(), 'ainess-web-startup-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  const webPackage = fileURLToPath(new URL('../', import.meta.url))
  const modules = join(sandbox, 'node_modules')
  await mkdir(join(modules, '@ainess'), { recursive: true })
  await symlink(webPackage, join(modules, '@ainess/rsc-client'), 'junction')
  const dependencies = ['@ainess/http', '@ainess/rsc', 'react', 'react-dom', 'react-server-dom-webpack']
  await Promise.all(dependencies.map(name => symlink(join(webPackage, 'node_modules', name),
    join(modules, name), 'junction')))
  const root = join(sandbox, 'source')
  await cp(fileURLToPath(new URL('./fixtures/shop/', import.meta.url)), root, { recursive: true })
  for (const [name, content] of Object.entries(publicFiles)) {
    const file = join(root, 'public', name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  const directory = join(sandbox, 'release')
  await buildWeb({ root, outputDir: directory, layout: 'src/web/layout.tsx', moduleId: 'shop', buildId: 'abort' })
  return directory
}

test('default site startup reads its RSC manifest once in the host', async t => {
  const directory = await publishShop(t)
  const manifest = join(await realpath(directory), 'rsc', 'rsc-manifest.json')
  let reads = 0
  const originalRead = files.readFile
  /** @param {Parameters<typeof files.readFile>} args */
  function observeRead(...args) {
    if (String(args[0]) === manifest) reads++
    return Reflect.apply(originalRead, files, args)
  }
  const read = t.mock.method(files, 'readFile', observeRead)
  syncBuiltinESMExports()
  t.after(() => {
    read.mock.restore()
    syncBuiltinESMExports()
  })

  const app = await defineApp({ plugins: { http: use(http), site: use(rscClient({ directory })) } }).start()
  t.after(() => app.stop())
  assert.equal(reads, 1)
})

test('rejects an invalid layout export during startup', async t => {
  const directory = await publishShop(t)
  await writeFile(join(directory, 'layout.mjs'), "export default { $$typeof: Symbol.for('audit.invalid') }\n")
  const app = defineApp({ plugins: { http: use(http), site: use(rscClient({ directory })) } })
  await assert.rejects(app.start(), error => error instanceof Error &&
    error.cause instanceof TypeError && /default component/.test(error.cause.message))
})

test('public assets preserve literal and URI-escaped URL segments for GET and HEAD', async t => {
  const filename = 'guide:copy+1$@&=,.txt'
  const path = `/manual/${filename}`
  const directory = await publishShop(t, {
    [`manual/${filename}`]: 'asset',
    [`manual/${filename.replace(':', '%3A')}`]: 'literal percent',
    'manual/head:override.txt': 'asset with a separate HEAD route',
  })
  const app = await defineApp({
    plugins: {
      http: use(http),
      head: use({
        inject: ['http'],
        apply(ctx) {
          ctx.http.route('HEAD', '/manual/head::override.txt', request => {
            request.set('X-Original-URL', request.originalUrl)
            request.set('X-Query-Value', String(request.query.mode))
            request.status = 202
          })
          ctx.http.use(async (request, next) => {
            await next()
            request.set('X-Restored-URL', request.url)
          })
        },
      }),
      site: use(rscClient({ directory })),
    },
    entries: { listener: use(httpListener, { host: '127.0.0.1', port: 0 }) },
  }).start()
  t.after(() => app.stop())
  const address = app.ctx.http.address()
  assert.ok(address)
  const origin = `http://127.0.0.1:${address.port}`

  for (const asset of [path, `/manual/${encodeURIComponent(filename)}`]) {
    const get = await fetch(origin + asset)
    assert.equal(get.status, 200, asset)
    assert.equal(await get.text(), 'asset')
    const head = await fetch(origin + asset, { method: 'HEAD' })
    assert.equal(head.status, 200, asset)
    assert.equal(head.headers.get('content-length'), '5')
    assert.equal(await head.text(), '')
  }
  const literalPercent = await fetch(origin + `/manual/${encodeURIComponent(filename.replace(':', '%3A'))}`)
  assert.equal(literalPercent.status, 200)
  assert.equal(await literalPercent.text(), 'literal percent')
  for (const separator of ['%2F', '%5C']) {
    const encoded = await fetch(origin + `/manual${separator}${encodeURIComponent(filename)}`)
    assert.equal(encoded.status, 404)
    await encoded.text()
  }

  const explicit = '/manual/head%3Aoverride.txt?mode=one%2Ftwo%2Bthree'
  const head = await fetch(origin + explicit, { method: 'HEAD' })
  assert.equal(head.status, 202)
  assert.equal(head.headers.get('X-Original-URL'), explicit)
  assert.equal(head.headers.get('X-Restored-URL'), explicit)
  assert.equal(head.headers.get('X-Query-Value'), 'one/two+three')
})

test('encoded semicolons do not redirect public assets to a semicolon-delimited route prefix', async t => {
  const directory = await publishShop(t, {
    readme: 'prefix file',
    'readme;note.txt': 'separate asset',
    'readme:part': 'prefix file with a colon',
    'readme:part;note.txt': 'separate asset with a colon',
  })
  for (const useSemicolonDelimiter of [true, false]) {
    // The HTTP plugin forwards this router-specific setting in JavaScript.
    /** @type {NonNullable<import('@ainess/http').HttpOptions['router']> & { useSemicolonDelimiter: boolean }} */
    const router = { useSemicolonDelimiter }
    const app = await defineApp({
      plugins: {
        http: use(http, { router }),
        site: use(rscClient({ directory })),
      },
      entries: { listener: use(httpListener, { host: '127.0.0.1', port: 0 }) },
    }).start()
    try {
      const address = app.ctx.http.address()
      assert.ok(address)
      const origin = `http://127.0.0.1:${address.port}`
      const literal = await fetch(origin + '/readme;note.txt')
      assert.equal(literal.status, 200)
      assert.equal(await literal.text(), useSemicolonDelimiter ? 'prefix file' : 'separate asset')
      for (const path of ['/readme%3Bnote.txt', '/readme%3Apart;note.txt']) {
        const escaped = await fetch(origin + path)
        const body = await escaped.text()
        assert.equal(escaped.status, 404, `${path} returned ${body}`)
      }
    } finally {
      await app.stop()
    }
  }
})

/** @param {string} file @param {string} event */
async function pauseImport(file, event) {
  const source = await readFile(file, 'utf8')
  await writeFile(file, `await new Promise(resolve => process.emit('${event}', resolve))\n${source}`)
}

for (const stage of ['application during layout import', 'plugin during Controller import']) {
  test(`cancels startup from the ${stage}`, { timeout: 10_000 }, async t => {
    const viaApp = stage.startsWith('application')
    const directory = await publishShop(t)
    const pending = join(directory, viaApp ? 'layout.mjs' : 'controllers/index.controller.js')
    const importStarted = 'ainess:web:test:import-started'
    await pauseImport(pending, importStarted)
    const abort = new AbortController()
    const reason = new Error('Startup cancelled')
    const site = rscClient({ directory, signal: viaApp ? undefined : abort.signal })
    const app = defineApp({ plugins: { http: use(http), site: use(site) } })
    const entered = once(process, importStarted, { signal: t.signal })
    const rejected = assert.rejects(app.start(viaApp ? { signal: abort.signal } : undefined),
      error => viaApp ? error === reason : error instanceof Error && error.cause === reason)
    // Surface setup failure immediately instead of waiting for an import that never began.
    const [release] = await Promise.race([entered, rejected.then(() => assert.fail('Startup ended before import'))])
    const deadline = new AbortController()
    try {
      abort.abort(reason)
      await Promise.race([rejected, delay(1_000, undefined, { signal: deadline.signal }).then(() => {
        assert.fail('Startup still waiting for module evaluation')
      })])
    } finally {
      deadline.abort()
      release()
      await rejected
    }
  })
}

test('removing an injected service cancels the pending startup and permits reactivation', {
  timeout: 10_000,
}, async t => {
  const directory = await publishShop(t)
  const importStarted = 'ainess:web:test:inject-import-started'
  await pauseImport(join(directory, 'layout.mjs'), importStarted)
  const ctx = new Context()
  try {
    await ctx.plugin(http).await()
    const mountProvider = () => ctx.plugin(provider => { provider.provide('auditToken', true) })
    const provider = mountProvider()
    await provider.await()
    const entered = once(process, importStarted, { signal: t.signal })
    const site = ctx.plugin(rscClient({ directory, inject: ['auditToken'] }))
    const [release] = await Promise.race([entered, site.await().then(() => assert.fail('Started before import'))])
    const deadline = new AbortController()
    const disposing = provider.dispose()
    try {
      await Promise.race([disposing, delay(1_000, undefined, { signal: deadline.signal }).then(() => {
        assert.fail('Provider disposal still waiting for module evaluation')
      })])
    } finally {
      deadline.abort()
      release()
      await disposing
    }
    await mountProvider().await()
    await site.await()
    await ctx.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
    const address = ctx.http.address()
    assert.ok(address)
    const response = await fetch(`http://127.0.0.1:${address.port}/api/health`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { status: 'ready' })
  } finally {
    await ctx.fiber.dispose()
  }
})

test('updating a parent cancels the old layout wait and starts the replacement site', { timeout: 10_000 }, async t => {
  const previous = await publishShop(t)
  const replacement = await publishShop(t)
  const importStarted = 'ainess:web:test:parent-update-import'
  await pauseImport(join(previous, 'layout.mjs'), importStarted)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(http).await()
  const entered = once(process, importStarted, { signal: t.signal })
  const parent = ctx.plugin({
    /** @param {Context} child @param {string} directory */
    async apply(child, directory) {
      await child.plugin(rscClient({ directory })).await()
    },
  }, previous)
  const [release] = await Promise.race([entered, parent.await().then(() => assert.fail('Started before import'))])
  const deadline = new AbortController()
  const updated = parent.update(replacement, true)
  try {
    await Promise.race([updated, delay(1_500, undefined, { signal: deadline.signal }).then(() => {
      assert.fail('Parent update still waiting for the old layout import')
    })])
    await ctx.plugin(httpListener, { host: '127.0.0.1', port: 0 }).await()
    const address = ctx.http.address()
    assert.ok(address)
    const response = await fetch(`http://127.0.0.1:${address.port}/api/health`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { status: 'ready' })
  } finally {
    deadline.abort()
    release()
    await updated
  }
})
