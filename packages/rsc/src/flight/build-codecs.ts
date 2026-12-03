import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../../', import.meta.url))
const nodePrelude = `
import { createRequire } from 'node:module'
const requireFromRuntime = createRequire(import.meta.url)
`
const browserPrelude = `
import React from 'react'
import ReactDOM from 'react-dom'
function requireFromRuntime(id) {
  if (id === 'react') return React
  if (id === 'react-dom') return ReactDOM
  throw new Error('Unknown React Flight runtime dependency: ' + id)
}
`

async function buildCodec(outDir: string, platform: 'node' | 'browser', prelude: string) {
  // Package the stock codec in a lexical scope with the host's module resolver.
  await build({
    absWorkingDir: root,
    stdin: { contents: `module.exports = require('react-server-dom-webpack/client.${platform}')`, resolveDir: root },
    bundle: true,
    format: 'cjs',
    platform,
    target: 'es2023',
    external: ['react', 'react-dom'],
    define: { 'process.env.NODE_ENV': '__rscMode' },
    logOverride: { 'suspicious-define': 'silent' },
    legalComments: 'inline',
    banner: { js: `${prelude}
export function createDecoder(loadModule, __rscMode) {
  const require = requireFromRuntime
  const __webpack_require__ = id => loadModule(id)
  const __webpack_chunk_load__ = () => { throw new Error('Unexpected Webpack chunk in Ainess Flight') }
  const __webpack_get_script_filename__ = __webpack_chunk_load__
  __webpack_require__.u = __webpack_chunk_load__
  const module = { exports: {} }
  const exports = module.exports
` },
    footer: { js: 'return module.exports\n}' },
    outfile: join(outDir, `generated-${platform}.js`),
  })
}

export async function buildFlightCodecs(outDir: string): Promise<void> {
  await Promise.all([buildCodec(outDir, 'node', nodePrelude), buildCodec(outDir, 'browser', browserPrelude)])
  const require = createRequire(import.meta.url)
  const versions = {
    react: require('react/package.json').version,
    reactDom: require('react-dom/package.json').version,
    flight: require('react-server-dom-webpack/package.json').version,
  }
  await writeFile(join(outDir, 'generated-runtime.js'), `export const flightVersions = ${JSON.stringify(versions)}\n`)
}
