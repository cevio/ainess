import { isRscIdentifier } from './manifest.js'
import type { RscRenderStream } from './renderer.js'

const functionErrorName = 'RscFunctionError'
const functionErrorCodes = ['BUILD_MISMATCH', 'FUNCTION_NOT_FOUND', 'INVALID_ARGUMENTS'] as const

export interface RscFunctionTarget {
  readonly moduleId: string
  readonly buildId: string
  readonly functionId: string
}

export interface RscFunctionRequest<RequestContext = unknown> {
  readonly target: RscFunctionTarget
  readonly contentType: string
  readonly body: AsyncIterable<Uint8Array>
  readonly context: RequestContext
  readonly signal?: AbortSignal
}

export interface RscFunctionInvoker<RequestContext = unknown> {
  invoke(request: RscFunctionRequest<RequestContext>): Promise<RscRenderStream>
}

export class RscFunctionError extends Error {
  constructor(
    readonly code: typeof functionErrorCodes[number],
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = functionErrorName
  }
}

/** Recognizes a provider's dispatch errors when packages resolve to separate module instances. */
export function isRscFunctionError(error: unknown): error is RscFunctionError {
  if (error instanceof RscFunctionError) return true
  if (!(error instanceof Error) || Object.getOwnPropertyDescriptor(error, 'name')?.value !== functionErrorName) {
    return false
  }
  const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value
  return functionErrorCodes.some(known => known === code)
}

export function formatRscFunctionReference({ moduleId, buildId, functionId }: RscFunctionTarget): string {
  if (!isRscIdentifier(moduleId) || !isRscIdentifier(buildId) || !isRscIdentifier(functionId)) {
    throw new TypeError('Invalid RSC server function reference')
  }
  return `${moduleId}/${buildId}/${functionId}`
}

export function parseRscFunctionReference(reference: string): RscFunctionTarget {
  const [moduleId, buildId, functionId, extra] = reference.split('/', 4)
  if (extra !== undefined || !isRscIdentifier(moduleId) || !isRscIdentifier(buildId) || !isRscIdentifier(functionId)) {
    throw new TypeError('Invalid RSC server function reference')
  }
  return { moduleId, buildId, functionId }
}
