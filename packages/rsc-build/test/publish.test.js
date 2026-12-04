import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { verifyRscArtifact } from '@ainess/rsc/artifact'
import { publishDirectory } from '@ainess/rsc-build/publish'
import { publishRscArtifact } from '../dist/publish.js'

/** @param {import('node:test').TestContext} t */
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-publish-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const options = {
    outputDir: join(directory, 'revision'),
    moduleId: 'example.module',
    buildId: 'revision',
    runtime: { format: 'fixture', react: '19.3.1', reactDom: '19.3.1', flight: '19.3.1' },
    entries: ['Primary', 'Secondary'],
  }
  return { directory, options }
}

/** @param {string} staging */
async function compile(staging) {
  await mkdir(join(staging, 'assets'))
  await writeFile(join(staging, 'server.js'), 'export {}')
  await writeFile(join(staging, 'assets/client.js'), 'export {}')
  await writeFile(join(staging, 'assets/main.css'), 'body { color: black }')
  return {
    targets: { server: 'server.js', browser: 'assets/client.js' },
    publicFiles: ['assets/client.js', 'assets/main.css'],
  }
}

test('staged directory publication reports the builder conflict and clears its own staging', async (t) => {
  const { directory, options } = await setup(t)
  const conflict = new Error('Destination already exists')
  await assert.rejects(publishDirectory(options.outputDir, async (staging) => {
    assert.equal((await readdir(directory)).length, 1)
    assert.notEqual(staging, options.outputDir)
    await writeFile(join(staging, 'pending.js'), 'export {}')
    await mkdir(options.outputDir)
  }, {
    stagingPrefix: '.fixture-',
    outputExists: () => conflict,
    cleanupFailed: () => assert.fail('Staging cleanup must succeed'),
  }), error => error === conflict)
  assert.deepEqual(await readdir(directory), ['revision'])
  assert.deepEqual(await readdir(options.outputDir), [])
})

test('publication produces one verified build with only declared browser files public', async (t) => {
  const { directory, options } = await setup(t)
  const manifest = await publishRscArtifact(options, compile)
  assert.deepEqual(manifest, await verifyRscArtifact(options.outputDir))
  assert.deepEqual(manifest.entries, options.entries)
  assert.equal(Object.hasOwn(manifest, 'styles'), false)
  assert.deepEqual(manifest.files.filter((file) => file.public).map((file) => file.path), [
    'assets/client.js',
    'assets/main.css',
  ])
  assert.deepEqual(await readdir(directory), ['revision'])
})

test('publication preserves an existing empty output directory and skips compilation', async (t) => {
  const { options } = await setup(t)
  await mkdir(options.outputDir)
  await assert.rejects(publishRscArtifact(options, () => assert.fail('Unexpected compilation')), /already exists/)
  assert.deepEqual(await readdir(options.outputDir), [])
})

test('publication preserves an output directory created while compilation is running', async (t) => {
  const { directory, options } = await setup(t)
  await assert.rejects(publishRscArtifact(options, async (staging) => {
    const output = await compile(staging)
    await mkdir(options.outputDir)
    return output
  }), /already exists/)
  assert.deepEqual(await readdir(directory), ['revision'])
  assert.deepEqual(await readdir(options.outputDir), [])
})

test('publication removes only staging when compilation fails or is cancelled', async (t) => {
  const { directory, options } = await setup(t)
  await writeFile(join(directory, 'unrelated'), 'preserve me')
  const failed = new Error('compilation failed')
  await assert.rejects(publishRscArtifact(options, async (staging) => {
    await compile(staging)
    throw failed
  }), (error) => error === failed)
  const cancellation = new AbortController()
  const reason = new Error('build cancelled')
  await assert.rejects(publishRscArtifact({ ...options, signal: cancellation.signal }, async (staging) => {
    const output = await compile(staging)
    cancellation.abort(reason)
    return output
  }), (error) => error === reason)
  assert.deepEqual(await readdir(directory), ['unrelated'])
})

test('publication preserves a compilation failure reported during cancellation', async t => {
  const { directory, options } = await setup(t)
  const cancellation = new AbortController()
  const failed = new Error('compilation failed')
  await assert.rejects(publishRscArtifact({ ...options, signal: cancellation.signal }, async staging => {
    await compile(staging)
    cancellation.abort(new Error('build cancelled'))
    throw failed
  }), error => error === failed)
  assert.deepEqual(await readdir(directory), [])
})

test('publication reports the caller reason when native file writing observes cancellation', async t => {
  const { directory, options } = await setup(t)
  const cancellation = new AbortController()
  const reason = new Error('stop writing artifacts')
  await assert.rejects(publishDirectory(options.outputDir, async staging => {
    cancellation.abort(reason)
    await writeFile(join(staging, 'output.mjs'), 'export {}', { signal: cancellation.signal })
  }, {
    stagingPrefix: '.fixture-', signal: cancellation.signal,
    outputExists: () => assert.fail('Output must not exist'),
    cleanupFailed: () => assert.fail('Staging cleanup must succeed'),
  }), error => error === reason)
  assert.deepEqual(await readdir(directory), [])
})

test('publication rejects missing public files and symlink outputs', async (t) => {
  const { directory, options } = await setup(t)
  await assert.rejects(publishRscArtifact(options, async (staging) => ({
    ...await compile(staging),
    publicFiles: ['assets/missing.js'],
  })), /public.*missing/)
  await assert.rejects(publishRscArtifact(options, async (staging) => {
    const output = await compile(staging)
    await symlink(join(staging, 'server.js'), join(staging, 'extra.js'))
    return output
  }), /regular file.*extra\.js/)
  assert.deepEqual(await readdir(directory), [])
})

test('two concurrent publishers leave exactly one complete build', { timeout: 5_000 }, async (t) => {
  const { directory, options } = await setup(t)
  /** @type {Array<() => void>} */
  const waiting = []
  /** @param {string} staging */
  async function concurrentCompile(staging) {
    const output = await compile(staging)
    await new Promise((resolve) => {
      waiting.push(() => resolve(undefined))
      if (waiting.length === 2) for (const release of waiting) release()
    })
    return output
  }
  const results = await Promise.allSettled([
    publishRscArtifact(options, concurrentCompile),
    publishRscArtifact(options, concurrentCompile),
  ])
  const success = results.find((result) => result.status === 'fulfilled')
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  assert.deepEqual(await verifyRscArtifact(options.outputDir), success?.value)
  assert.deepEqual(await readdir(directory), ['revision'])
})
