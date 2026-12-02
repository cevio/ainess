import { isRscIdentifier } from './manifest.js'
import type { RscRenderStream } from './renderer.js'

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
    readonly code: 'BUILD_MISMATCH' | 'FUNCTION_NOT_FOUND' | 'INVALID_ARGUMENTS',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'RscFunctionError'
  }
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
