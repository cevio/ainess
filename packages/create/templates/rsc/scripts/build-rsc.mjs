import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWeb } from '@ainess/rsc-site-build'
import { runBuild } from './build.mjs'

const release = process.argv[2]
if (release) {
  await buildWeb({
    root: fileURLToPath(new URL('../', import.meta.url)),
    outputDir: join(release, 'rsc'),
    controllers: 'src/controllers',
    layout: 'src/view/layout.tsx',
    publicDir: 'src/view/public',
    moduleId: 'site',
    buildId: basename(release),
  })
} else {
  await runBuild({ part: 'rsc', development: process.env.NODE_ENV === 'development' })
}
