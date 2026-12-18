import type { Context, Disposable } from '@deepseek-ai/cordis'
import type {
  WebSocketConnection, WebSocketMessage, WebSocketRoute, WebSocketService,
  WebSocketProxyMatch, WebSocketProxyRequest, WebSocketProxyOptions, WebSocketProxyDecision,
} from '@ainess/websocket'
import { defineWebSocketEndpoint, defineWebSocketMethod, WebSocketMethodMode } from '@ainess/websocket'
import { websocketRoutes } from '@ainess/websocket/loader'
import type { StandardSchemaV1 } from '@standard-schema/spec'

declare const ctx: Context

const service: WebSocketService = ctx.websocket
const relay: WebSocketProxyOptions = {
  match(input: WebSocketProxyMatch) {
    // @ts-expect-error Only a claimed handshake gets a cancellation signal.
    void input.signal
    return input.pathname.startsWith('/relay/')
  },
  async resolve({ request, requestTarget, signal }: WebSocketProxyRequest): Promise<WebSocketProxyDecision> {
    signal.throwIfAborted()
    if (!request.headers.origin) return { status: 403 }
    return {
      target: { protocol: 'wss:', hostname: 'example.test', port: 443 },
      requestTarget, forwardHeaders: ['cookie'] as const,
    }
  },
}
const remove: Disposable<Promise<void>> = service.proxy(relay)
void remove
// @ts-expect-error An asynchronous match cannot participate in HTTP upgrade dispatch.
ctx.websocket.proxy({ ...relay, match: async () => true })

ctx.websocket.route('/echo', {
  onMessage(connection, message) {
    const state: undefined = connection.state
    const payload: WebSocketMessage = message
    void state
    return connection.send(payload)
  },
})

ctx.websocket.route('/identity', {
  async authorize({ request, signal }) {
    signal.throwIfAborted()
    const user = request.headers['x-user']
    if (typeof user !== 'string') return { accept: false, status: 401 }
    return { accept: true, state: { user } }
  },
  onMessage(connection) {
    const typed: WebSocketConnection<{ user: string }> = connection
    return typed.send(typed.state.user)
  },
})

const typedRoute: WebSocketRoute<{ user: string }> = {
  authorize: () => ({ accept: true, state: { user: 'demo' } }),
  onMessage(connection) {
    return connection.send(connection.state.user)
  },
}
ctx.websocket.route('/typed', typedRoute)

declare const stringSchema: StandardSchemaV1<unknown, string>
declare const numberSchema: StandardSchemaV1<unknown, number>

ctx.websocket.route('/named', defineWebSocketEndpoint({
  authorize: () => ({ accept: true, state: { user: 'demo' } }),
  methods: {
    identity: {
      handle(_data, { connection }) {
        return connection.state.user.toUpperCase()
      },
    },
    stream: defineWebSocketMethod({
      mode: WebSocketMethodMode.Bidi,
      schema: stringSchema,
      inputSchema: numberSchema,
      async *handle(data, { input }) {
        for await (const value of input) yield data.toUpperCase() + value.toFixed(2)
      },
    }),
    upload: {
      mode: WebSocketMethodMode.ClientStream,
      async handle(_data, { connection, input }) {
        const source: AsyncIterable<unknown> = input
        for await (const item of source) return { item, user: connection.state.user.toUpperCase() }
      },
    },
  },
  events: {
    changed: {
      schema: numberSchema,
      handle(value, { emit }) { return emit('output', value.toFixed(2)) },
    },
  },
}))

defineWebSocketEndpoint({ methods: {
  // @ts-expect-error A server-streaming method must return a stream.
  invalidOutput: { mode: WebSocketMethodMode.ServerStream, handle: () => 1 },
  // @ts-expect-error Only methods with streaming input can declare a chunk schema.
  invalidSchema: { inputSchema: stringSchema, handle: () => undefined },
} })

// @ts-expect-error A unary method cannot validate streaming input.
defineWebSocketMethod({ mode: WebSocketMethodMode.Unary, inputSchema: stringSchema, handle: () => undefined })

// @ts-expect-error Declaring a typed startup schema requires its runtime validator.
defineWebSocketMethod<typeof stringSchema>({ handle: data => data.toUpperCase() })

// @ts-expect-error Declaring a typed chunk schema requires its runtime validator.
defineWebSocketMethod<undefined, typeof numberSchema>({ mode: WebSocketMethodMode.ClientStream, handle: () => 1 })

defineWebSocketEndpoint<{ changed: typeof numberSchema, notice: undefined }>({
  events: {
    changed: { schema: numberSchema, handle: (value, { emit }) => emit('output', value.toFixed(2)) },
    notice: {
      handle(value) {
        // @ts-expect-error An event without a validator receives unknown data.
        value.toFixed(2)
      },
    },
  },
})

defineWebSocketEndpoint<{ changed: typeof numberSchema }>({
  events: {
    // @ts-expect-error Declaring a typed event schema requires its runtime validator.
    changed: { handle: (value, { emit }) => emit('output', value.toFixed(2)) },
  },
})

defineWebSocketEndpoint<{ user: string }, { changed: typeof numberSchema }>({
  authorize: () => ({ accept: true, state: { user: 'demo' } }),
  events: {
    // @ts-expect-error Authorization does not supply the event's runtime validator.
    changed: { handle: (value, { connection, emit }) => emit(connection.state.user, value.toFixed(2)) },
  },
})

// @ts-expect-error The loader exposes its service dependencies by name.
const numericService: number = websocketRoutes({ directory: '.' }).inject[0]
void numericService
