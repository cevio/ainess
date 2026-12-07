import { EntitySchema } from 'typeorm'

export const invalidEntity = new EntitySchema({
  name: 'Invalid',
  columns: { text: { type: String } },
})
