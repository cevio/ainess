import { defineModel, defineModelOperation, type InferModel } from '@ainess/model'

const app = defineModel('app', {
  status: defineModelOperation({
    schema: {
      '~standard': {
        version: 1,
        vendor: 'ainess-starter',
        validate(value: unknown) {
          if (value === undefined) return { value }
          return { issues: [{ message: 'Expected no input' }] }
        },
      },
    },
    execute: () => ({ ok: true }),
  }),
})

declare module '@ainess/model' {
  interface ModelTypes {
    app: InferModel<typeof app>
  }
}

export default app
