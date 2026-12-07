import { typeormFromConfig } from '@ainess/typeorm/config-center'
import type { Context } from '@deepseek-ai/cordis'
import { EntitySchema } from 'typeorm'
import { use } from '../../framework/dist/index.js'

declare const ctx: Context
const configured = typeormFromConfig({ namespace: 'database', paths: [['main']] })
const note = new EntitySchema({
  name: 'Note',
  columns: { id: { type: Number, primary: true } },
})

ctx.plugin(configured)
use(configured)
use(configured, { entities: [note], synchronize: false })
ctx.plugin(configured, {
  type: 'postgres',
  url: process.env.DATABASE_URL,
  password: async () => 'credential',
})
use(configured, { type: 'postgres', replication: { master: { password: 'local' } } })
// @ts-expect-error Replica arrays replace the YAML array, so each supplied server must retain native types.
use(configured, { type: 'postgres', replication: { slaves: [{ port: '5432' }] } })
// @ts-expect-error The overrides retain TypeORM's native option types.
use(configured, { port: '5432' })
// @ts-expect-error Unknown fields are rejected.
use(configured, { entity: note })
await ctx.typeorm.query('SELECT 1')
