import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import files, { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { isVerifiedRscArtifact, openRscArtifact, verifyRscArtifact } from '@ainess/rsc/artifact'
import { startRscArtifactWorker } from '@ainess/rsc/worker'
import { assertRscCompatibility, parseRscManifest, RSC_FLIGHT_RUNTIME, RSC_MANIFEST } from '@ainess/rsc/manifest'
import { getRscBuildAssets } from '@ainess/rsc/modules'

const source = 'export const entries = {}'

/** @type {import('@ainess/rsc/manifest').RscManifest} */
const manifest = {
  version: 1,
  moduleId: 'catalog.entries',
  buildId: 'build-a',
  runtime: { format: 'flight-test', react: '19.3.1', reactDom: '19.3.1', flight: '19.3.1' },
  entries: ['Summary', 'Detail'],
  targets: { server: 'server/index.js' },
  files: [{
    path: 'server/index.js',
    sha256: createHash('sha256').update(source).digest('hex'),
    size: Buffer.byteLength(source),
  }],
}

/** @param {import('node:test').TestContext} t */
async function artifact(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-artifact-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(join(directory, 'server'))
  await writeFile(join(directory, 'server/index.js'), source)
  await writeFile(join(directory, RSC_MANIFEST), JSON.stringify(manifest))
  return directory
}

test('a module with several named entries can have a server-only artifact', async (t) => {
  const directory = await artifact(t)
  assert.deepEqual(parseRscManifest(manifest), manifest)
  assert.deepEqual(await verifyRscArtifact(directory), manifest)
})

test('a local artifact Worker requires a verified immutable handle', async t => {
  const verified = await openRscArtifact(await artifact(t))
  const copy = structuredClone(verified)
  assert.ok(Object.isFrozen(verified))
  assert.ok(Object.isFrozen(verified.manifest))
  assert.equal(isVerifiedRscArtifact(verified), true)
  for (const value of [copy, undefined, null, 0]) assert.equal(isVerifiedRscArtifact(value), false)
  await assert.rejects(startRscArtifactWorker(copy), /openRscArtifact/)
})

test('manifest validates version, safe paths, unique entries and declared targets', () => {
  assert.throws(() => parseRscManifest({ ...manifest, version: 2 }), /version/)
  assert.throws(() => parseRscManifest({ ...manifest, buildId: '../other' }), /buildId/)
  assert.throws(() => parseRscManifest({ ...manifest, entries: ['Detail', 'Detail'] }), /entries/)
  assert.throws(() => parseRscManifest({ ...manifest, targets: { server: 'absent.js' } }), /declared/)
  for (const path of ['../secret.js', '/secret.js', 'C:/secret.js', 'assets\\secret.js', 'server//index.js']) {
    assert.throws(() => parseRscManifest({
      ...manifest,
      files: [{ ...manifest.files[0], path }],
    }), /path/)
  }
  assert.throws(() => parseRscManifest({ ...manifest, files: [...manifest.files, ...manifest.files] }), /duplicate/)
})

test('manifest requires private server files and a public browser entry', () => {
  assert.throws(() => parseRscManifest({
    ...manifest,
    files: [{ ...manifest.files[0], public: true }],
  }), /server.*private/)
  assert.throws(() => parseRscManifest({
    ...manifest,
    targets: { ...manifest.targets, browser: 'hydrate.js' },
    files: [...manifest.files, { ...manifest.files[0], path: 'hydrate.js' }],
  }), /browser.*public/)
  const browser = {
    ...manifest,
    targets: { ...manifest.targets, browser: 'hydrate.js' },
    files: [...manifest.files, { ...manifest.files[0], path: 'hydrate.js', public: true }],
  }
  assert.deepEqual(parseRscManifest(browser), browser)
})

test('styles accepts ordered public assets and can be empty or omitted', () => {
  const paths = ['css/theme', 'assets/shell.css']
  const files = [...manifest.files, ...paths.map(path => ({ ...manifest.files[0], path, public: true }))]
  const parsed = parseRscManifest({ ...manifest, files, styles: paths })
  assert.deepEqual(parsed.styles, paths)
  assert.ok(Object.isFrozen(parsed.styles))
  assert.deepEqual(parseRscManifest({ ...manifest, styles: [] }).styles, [])
  assert.equal(parseRscManifest(manifest).styles, undefined)
  for (const styles of [null, 'css/theme', ['missing.css'], [manifest.targets.server], [paths[0], paths[0]]]) {
    assert.throws(() => parseRscManifest({ ...manifest, files, styles }), /style/i)
  }
})

test('a verified stylesheet URI encodes Unicode names and rejects malformed path strings', async t => {
  const directory = await artifact(t)
  const path = 'assets/cart-🛒.css'
  const css = 'button { color: red }'
  const file = { path, size: Buffer.byteLength(css), sha256: createHash('sha256').update(css).digest('hex'), public: true }
  const fileManifest = { ...manifest, runtime: RSC_FLIGHT_RUNTIME, styles: [path], files: [...manifest.files, file] }
  await mkdir(join(directory, 'assets'))
  await writeFile(join(directory, path), css)
  await writeFile(join(directory, RSC_MANIFEST), JSON.stringify(fileManifest))
  const verified = await openRscArtifact(directory)
  assert.deepEqual(getRscBuildAssets(verified, '/files').styles, ['/files/assets/cart-%F0%9F%9B%92.css'])
  const malformed = { ...file, path: 'assets/invalid-\uD800.css' }
  assert.throws(() => parseRscManifest({ ...fileManifest, styles: [malformed.path], files: [...manifest.files, malformed] }),
    /safe relative file path/)
})

test('compatibility includes the Flight format and exact runtime versions', () => {
  assert.doesNotThrow(() => assertRscCompatibility(manifest.runtime, { ...manifest.runtime }))
  assert.throws(() => assertRscCompatibility({ ...manifest.runtime, format: 'different' }, manifest.runtime), /format/)
  assert.throws(() => assertRscCompatibility({ ...manifest.runtime, react: '19.3.2' }, manifest.runtime), /react/)
})

test('verification rejects changed bytes even when the size matches', async (t) => {
  const directory = await artifact(t)
  await writeFile(join(directory, 'server/index.js'), source.replace('entries', 'exports'))
  await assert.rejects(verifyRscArtifact(directory), /SHA-256/)
})

test('verification rejects missing and undeclared files', async (t) => {
  const directory = await artifact(t)
  await writeFile(join(directory, 'server/old.js'), '')
  await assert.rejects(verifyRscArtifact(directory), /undeclared.*server\/old\.js/)
  await rm(join(directory, 'server/old.js'))
  await rm(join(directory, 'server/index.js'))
  await assert.rejects(verifyRscArtifact(directory), /missing.*server\/index\.js/)
})

test('verification rejects symlinks even when the target content matches', async (t) => {
  const directory = await artifact(t)
  const outside = await artifact(t)
  await rm(join(directory, 'server/index.js'))
  await symlink(join(outside, 'server/index.js'), join(directory, 'server/index.js'))
  await assert.rejects(verifyRscArtifact(directory), /regular file.*server\/index\.js/)
})

test('a trailing path separator cannot conceal an artifact root symlink', async (t) => {
  const directory = await artifact(t)
  const link = join(await artifact(t), 'linked-build')
  await symlink(directory, link, 'dir')
  await assert.rejects(verifyRscArtifact(link + sep), /root must be a directory/)
})

test('verification checks cancellation before opening an artifact', async () => {
  const reason = new Error('deployment cancelled')
  await assert.rejects(verifyRscArtifact('/missing', { signal: AbortSignal.abort(reason) }), (error) => error === reason)
})

test('artifact verification preserves a filesystem failure reported during cancellation', async t => {
  const missing = join(await artifact(t), 'missing')
  const owner = new AbortController()
  const lstat = files.lstat
  const mock = t.mock.method(files, 'lstat', async (/** @type {string} */ path) => {
    try {
      return await lstat(path)
    } catch (error) {
      if (path === missing) owner.abort(new Error('deployment cancelled'))
      throw error
    }
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  await assert.rejects(verifyRscArtifact(missing, { signal: owner.signal }), { code: 'ENOENT', path: missing })
})
