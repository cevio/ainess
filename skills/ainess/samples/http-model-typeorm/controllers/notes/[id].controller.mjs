import { defineController } from '@ainess/http'
import { getHttpRequestSignal } from '@ainess/http/request-signal'

export default (ctx) => ({
  method: 'GET',
  middlewares: [defineController(async (request, { params }) => {
    const find = ctx.models.notes.find
    const parsed = await find.inputSchema['~standard'].validate(params.id)
    if (parsed.issues) return request.throw(400, 'Invalid note ID', { issues: parsed.issues })

    const note = await find(parsed.value, { caller: null, signal: getHttpRequestSignal() })
    if (!note) return request.throw(404, 'Note not found')
    return note
  })],
})
