import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildRscModule } from '@ainess/rsc-build'
import { verifyRscArtifact } from '@ainess/rsc/artifact'

/** @param {import('node:test').TestContext} t @param {Record<string, string>} files */
async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'ainess-styles-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await symlink(fileURLToPath(new URL('../node_modules/', import.meta.url)), join(root, 'node_modules'), 'junction')
  const sources = {
    'page.jsx': "import { Card } from './client.jsx'; export default function Page() { return <Card/> }",
    'client.jsx': "'use client'; import './style.css'; export function Card() { return <button /> }",
    ...files,
  }
  for (const [file, body] of Object.entries(sources)) {
    await mkdir(join(root, dirname(file)), { recursive: true })
    await writeFile(join(root, file), body)
  }
  return root
}

/** @param {string} root @param {string} moduleId @param {string} buildId @param {boolean} [retainSsrCssAssets] */
async function publish(root, moduleId, buildId, retainSsrCssAssets) {
  const outputDir = join(root, moduleId, buildId)
  const manifest = await buildRscModule({
    root, moduleId, buildId, outputDir, entries: { main: { source: 'page.jsx' } }, retainSsrCssAssets,
  })
  assert.equal(manifest.styles?.length, 1, 'one browser entry stylesheet')
  const [cssPath] = manifest.styles ?? []
  return { outputDir, manifest, cssPath, css: await readFile(join(outputDir, cssPath), 'utf8') }
}

test('SSR publishes JavaScript and matching CSS module names without duplicating browser CSS files', async t => {
  const root = await fixture(t, {
    'package.json': JSON.stringify({ imports: { '#asset': { node: './read-ssr.mjs', default: './read-browser.mjs' } } }),
    'client.jsx': `'use client'; import styles from './tile.module.css'; import { readSvg } from '#asset';
      export const tile = styles.tile;
      export { readSvg };
      export const loadLabel = () => import('./label.mjs');
      export function Card() { return <button className={tile} /> }`,
    'tile.module.css': '.tile { background: url(./tile.svg) }',
    'tile.svg': '<svg/>',
    'label.mjs': 'export const label = "dynamic JS"',
    'read-browser.mjs': 'export function readSvg() { return null }',
    'read-ssr.mjs': `import { readdirSync, readFileSync } from 'node:fs';
      export function readSvg() {
        const directory = new URL('./assets/', import.meta.url);
        const [name] = readdirSync(directory);
        return readFileSync(new URL(name, directory), 'utf8');
      }`,
  })
  const { outputDir, manifest, css } = await publish(root, 'styled', 'current')
  const styleFiles = manifest.files.filter(file => /\.(css|svg)$/.test(file.path))
  assert.equal(styleFiles.length, 2)
  assert.ok(styleFiles.every(file => file.public && file.path.startsWith('browser/')))
  assert.deepEqual(await verifyRscArtifact(outputDir), manifest)

  /** @param {string} root @param {string | undefined} target */
  async function client(root, target) {
    assert.ok(target)
    const { clientModules } = await import(pathToFileURL(join(root, target)).href)
    const [load] = Object.values(clientModules)
    return load()
  }
  const ssr = await client(outputDir, manifest.targets.ssr)
  const browser = await client(outputDir, manifest.targets.browser)
  assert.equal(ssr.tile, browser.tile)
  assert.ok(css.includes('.' + ssr.tile))
  assert.equal((await ssr.loadLabel()).label, 'dynamic JS')

  const legacy = await publish(root, 'styled', 'legacy', true)
  assert.ok(legacy.manifest.files.some(file => file.path.startsWith('ssr/assets/') && file.path.endsWith('.svg')))
  assert.equal((await client(legacy.outputDir, legacy.manifest.targets.ssr)).readSvg(), '<svg/>')
})

test('CSS keeps browser-owned URLs and publishes relative url() assets with their search and fragment', async t => {
  const root = await fixture(t, {
    'client.jsx': `'use client'; import './style.css'; export { default as label } from './100%.txt';
      export function Card() { return <button /> }`,
    'style.css': `@import "./nested/dark%20theme.css?version=2" layer(colors) screen;
      .cover { background: url("/theme/banner.svg?mode=large#cover"); filter: url(#shadow) }
      .literal { content: url('./100%.txt') } .encoded { content: url('./100%25.txt') }
      .download { content: url('./download.css') }`,
    'nested/dark theme.css': `.badge { background: url("../images/tile%20%23mark.sprite?palette=2#small") }
      .large { background: url("../images/tile%20%23mark.sprite?palette=3#large") }`,
    'images/tile #mark.sprite': '<svg/>',
    '100%.txt': 'still text when imported by JavaScript',
    'download.css': 'html { color: darkred }',
  })
  const { outputDir, manifest, cssPath, css } = await publish(root, 'pack', 'v1')
  assert.match(css, /@media screen/)
  assert.match(css, /@layer colors/)
  assert.match(css, /\/theme\/banner\.svg\?mode=large#cover/)
  assert.match(css, /url\(["']?#shadow/)
  const url = css.match(/url\(["']?([^"')]+)\?palette=2#small/)
  assert.ok(url, css)
  assert.ok(css.includes(url[1] + '?palette=3#large'), css)
  const asset = posix.join(posix.dirname(cssPath), url[1])
  assert.ok(manifest.files.some(file => file.path === asset && file.public), asset)
  assert.equal(await readFile(join(outputDir, asset), 'utf8'), '<svg/>')
  const downloaded = manifest.files.find(file => file.public && file.path.endsWith('.css') && file.path !== cssPath)
  assert.ok(downloaded, 'CSS used as a resource remains public')
  assert.equal(await readFile(join(outputDir, downloaded.path), 'utf8'), 'html { color: darkred }')
  assert.deepEqual(manifest.styles, [cssPath])
  assert.equal(manifest.files.filter(file => file.public && file.path.endsWith('.txt')).length, 1)
  assert.ok(manifest.targets.browser)
  const { clientModules } = await import(pathToFileURL(join(outputDir, manifest.targets.browser)).href)
  const [load] = Object.values(clientModules)
  assert.equal((await load()).label, 'still text when imported by JavaScript')
})

test('local CSS names agree across targets and checkouts and distinguish module and build IDs', async t => {
  const files = {
    'client.jsx': `'use client'; import { tile } from './views/theme.js';
      export { tile }; export function Card() { return <b className={tile} /> }`,
    'views/theme.js': "export { tile } from 'design-tokens'",
    'views/node_modules/design-tokens/package.json': '{"exports":"./card.module.css"}',
    'views/node_modules/design-tokens/card.module.css':
      '.tile { composes: base from "./nested/base.module.css"; color: red } :global(.theme){color:blue}',
    'views/node_modules/design-tokens/nested/base.module.css': '.base { display: block }',
  }
  const root = await fixture(t, files)
  const other = await fixture(t, files)
  /** @param {string} location @param {string} moduleId @param {string} buildId */
  async function names(location, moduleId, buildId) {
    const { manifest, outputDir, css } = await publish(location, moduleId, buildId)
    async function tile(/** @type {string|undefined} */ index) {
      assert.ok(index)
      const { clientModules } = await import(pathToFileURL(join(outputDir, index)).href)
      const [load] = Object.values(clientModules)
      return /** @type {string} */ ((await load()).tile)
    }
    const local = await tile(manifest.targets.browser)
    assert.equal(local, await tile(manifest.targets.ssr))
    const parts = local.split(' ')
    assert.equal(parts.length, 2)
    for (const name of parts) assert.ok(css.includes('.' + name), css)
    assert.ok(css.includes('.theme'), css)
    return parts
  }
  const first = await names(root, 'cards', 'a-b')
  assert.deepEqual(await names(other, 'cards', 'a-b'), first)
  const versions = [first, await names(root, 'cards', 'a.b'), await names(root, 'other', 'a-b')]
  assert.equal(new Set(versions.flat()).size, 6)
})
