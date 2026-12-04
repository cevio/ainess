import { captureStandardSchemaValidator } from '@ainess/runtime'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { HttpRouteMiddleware } from './index.js'

type RouteContext = Parameters<HttpRouteMiddleware>[0]
type ControllerHandler<Input> = (request: RouteContext, input: Input) => unknown

export interface HttpControllerInput extends Pick<RouteContext, 'params' | 'query'> {
  body: unknown
}

export interface HttpControllerOptions<Input> {
  schema: StandardSchemaV1<unknown, Input>
  handle: ControllerHandler<Input>
}

interface UnvalidatedControllerOptions {
  schema?: undefined
  handle: ControllerHandler<HttpControllerInput>
}

export function defineController(handle: ControllerHandler<HttpControllerInput>): HttpRouteMiddleware
export function defineController<Input>(options: HttpControllerOptions<Input>): HttpRouteMiddleware
export function defineController(options: UnvalidatedControllerOptions): HttpRouteMiddleware
export function defineController<Input>(
  controller: ControllerHandler<HttpControllerInput> | HttpControllerOptions<Input> | UnvalidatedControllerOptions,
): HttpRouteMiddleware {
  const options = 'handle' in controller ? controller : { handle: controller, schema: undefined }
  const { handle, schema } = options
  if (typeof handle !== 'function') throw new TypeError('Controller handle must be a function')
  const validate = schema === undefined ? undefined : captureStandardSchemaValidator(schema)
  if (schema !== undefined && !validate) {
    throw new TypeError('Controller schema must provide Standard Schema validation')
  }
  return async (request) => {
    const { body } = request.request as typeof request.request & { body?: unknown }
    const input: HttpControllerInput = { params: request.params, query: request.query, body }

    let result: unknown
    if (validate) {
      const parsed = await validate(input)
      if (parsed.issues) return request.throw(400, 'Invalid request', { issues: parsed.issues })
      result = await Reflect.apply(handle, options, [request, parsed.value])
    } else {
      result = await Reflect.apply(handle, options, [request, input])
    }

    if (result !== undefined) request.body = result
  }
}
