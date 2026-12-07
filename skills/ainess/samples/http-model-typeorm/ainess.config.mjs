import { defineApp, use } from '@ainess/framework'
import { http, httpListener } from '@ainess/http'
import { models } from '@ainess/model'
import { typeorm } from '@ainess/typeorm'
import { note } from './note-entity.mjs'

export function createApp(port = 3000) {
  return defineApp({
    services: false,
    plugins: [
      use(typeorm, { type: 'sqljs', entities: [note], synchronize: true }),
      use(models, { directory: new URL('./models/', import.meta.url) }),
      use(http, {
        controllers: {
          directory: new URL('./controllers/', import.meta.url),
          prefix: '/api',
          inject: ['models', 'models.notes', 'models.notes.find'],
        },
      }),
      use({
        name: 'seed-notes',
        inject: ['typeorm'],
        async apply(ctx) {
          await ctx.typeorm.getRepository(note).insert({ id: 1, text: 'Ainess' })
        },
      }),
    ],
    entries: [
      use(httpListener, { host: '127.0.0.1', port }),
    ],
  })
}

export default createApp()
