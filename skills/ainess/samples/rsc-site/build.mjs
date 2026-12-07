import { fileURLToPath } from 'node:url'
import { buildWeb } from '@ainess/rsc-site-build'

const manifest = await buildWeb({
  root: fileURLToPath(new URL('./', import.meta.url)),
  outputDir: 'release',
  layout: 'src/web/layout.tsx',
  moduleId: 'catalog',
  buildId: 'demo-1',
})

console.log(manifest.pages.map(({ path }) => path).join('\n'))
