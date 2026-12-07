import { use } from '@ainess/framework'
import { rscClientFromConfig } from '@ainess/rsc-client/config-center'

const site = rscClientFromConfig({ namespace: 'site', paths: [['metadata']] })

use(site, {
  directory: './release',
  title: 'Ainess',
  inject: ['audit'],
  context(request) { return { path: request.path } },
})

// @ts-expect-error The application supplies the local release directory.
use(site)
// @ts-expect-error The local override cannot replace the required release directory.
use(site, { lang: 'zh-CN' })
