import assert from 'node:assert/strict'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createMicroClient } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RegistryServer } from '@ainess/registry-server'
import { RpcServer } from '@ainess/rpc'
import {
  createMicroRscFunctionInvoker, createMicroRscRenderer, createRscFunctionRpcMethod, createRscRpcMethod,
} from '@ainess/rsc/micro'
import { startRscWorker } from '@ainess/rsc/worker'

const identity = { moduleId: 'catalog', buildId: 'current' }
const manifest = { ...identity, entries: ['catalog'] }
const renderRequest = { target: { ...identity, entryId: 'former-product' }, input: null, context: null }

/** @param {boolean} read */
function functionRequest(read) {
  return {
    target: { ...identity, functionId: 'save' },
    contentType: 'text/plain',
    body: (async function* () { yield Buffer.from('["product-42"]') })(),
    context: { read },
  }
}

/** @param {import('node:test').TestContext} t */
async function copyProvider(t) {
  const root = await mkdtemp(join(tmpdir(), 'ainess-rsc-provider-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await cp(new URL('./', import.meta.resolve('@ainess/rsc')), join(root, 'dist'), { recursive: true })
  await writeFile(join(root, 'package.json'), '{"type":"module"}')
  return { root, entry: pathToFileURL(join(root, 'dist', 'index.js')).href }
}

test('a Worker preserves dispatch errors from a separately installed RSC provider', async t => {
  const { root, entry } = await copyProvider(t)
  const source = join(root, 'worker.mjs')
  await writeFile(source, `
    import { createRscRenderer, RscFunctionError } from ${JSON.stringify(entry)}
    import { serveRscWorker } from ${JSON.stringify(import.meta.resolve('@ainess/rsc/worker'))}
    const renderer = createRscRenderer({
      manifest: ${JSON.stringify(manifest)},
      async *render() { yield Uint8Array.of(1) },
    })
    serveRscWorker(renderer, { functions: {
      async invoke({context}) {
        const error = new RscFunctionError('FUNCTION_NOT_FOUND', 'This item is no longer available')
        if (!context.read) throw error
        return { flight: (async function* () { throw error })(), async close() {} }
      },
    } })
  `)
  const worker = await startRscWorker(source)
  try {
    await assert.rejects(worker.render(renderRequest), { name: 'RscRenderError', code: 'ENTRY_NOT_FOUND' })
    const functions = worker.functions
    assert.ok(functions)
    await assert.rejects(functions.invoke(functionRequest(false)),
      { name: 'RscFunctionError', code: 'FUNCTION_NOT_FOUND' })
    const result = await functions.invoke(functionRequest(true))
    await assert.rejects(result.flight[Symbol.asyncIterator]().next(),
      { name: 'RscFunctionError', code: 'FUNCTION_NOT_FOUND' })
    await result.close()
  } finally {
    await worker.close()
  }
})

test('Micro maps dispatch errors from a separately installed RSC provider', async t => {
  const { entry } = await copyProvider(t)
  const provider = /** @type {typeof import('@ainess/rsc')} */ (await import(entry))
  const renderer = provider.createRscRenderer({ manifest, async *render() { yield Uint8Array.of(1) } })
  const host = '127.0.0.1'
  const directory = await RegistryServer.listen({ host, port: 0 })
  t.after(() => directory.close())
  const registry = await RegistryClient.connect(directory.address)
  t.after(() => registry.close())
  const server = await RpcServer.listen({
    host,
    port: 0,
    methods: [
      createRscRpcMethod(renderer),
      createRscFunctionRpcMethod({
        async invoke() { throw new provider.RscFunctionError('INVALID_ARGUMENTS', 'An item ID is required') },
      }),
    ],
  })
  t.after(() => server.close())
  const service = 'rsc.catalog'
  await registry.discovery.register({ ...server.address, services: [service] })
  const micro = createMicroClient({ discovery: registry.discovery })
  t.after(() => micro.close())
  const remote = createMicroRscRenderer(micro, { service })
  const flight = await remote.render(renderRequest)
  await assert.rejects(flight.flight[Symbol.asyncIterator]().next(), { code: 'NOT_FOUND' })
  await flight.close()

  const functions = createMicroRscFunctionInvoker(micro, { service })
  const result = await functions.invoke(functionRequest(false))
  await assert.rejects(result.flight[Symbol.asyncIterator]().next(),
    { name: 'RscFunctionError', code: 'INVALID_ARGUMENTS' })
  await result.close()
})
