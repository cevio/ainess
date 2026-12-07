import { defineModel, defineModelOperation } from '@ainess/model'
import { note } from '../note-entity.mjs'

export default defineModel('notes', {
  find: defineModelOperation({
    schema: {
      '~standard': {
        version: 1,
        vendor: 'notes-example',
        validate(value) {
          if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
            const id = Number(value)
            if (Number.isSafeInteger(id)) return { value: id }
          }
          return { issues: [{ message: 'Expected a positive integer ID' }] }
        },
      },
    },
    inject: ['typeorm'],
    execute(id, { signal }, { typeorm }) {
      signal?.throwIfAborted()
      return typeorm.getRepository(note).findOneBy({ id })
    },
  }),
})
