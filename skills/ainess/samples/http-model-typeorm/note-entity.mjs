import { EntitySchema } from 'typeorm'

export const note = new EntitySchema({
  name: 'Note',
  columns: {
    id: { type: Number, primary: true },
    text: { type: String },
  },
})
