import { deferred } from './deferred.js'
import type { Deferred } from './deferred.js'
import { methodNameLength } from './messages.js'
import { RpcError, RpcMode } from './types.js'
import type { RpcMethod } from './types.js'

const preparedReceivers = new WeakMap<RpcMethod, object>()

function validateDefinition(mode: unknown, handle: unknown): void {
  if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < RpcMode.Unary || mode > RpcMode.Bidi) {
    throw new RpcError('INVALID_ARGUMENT', 'Invalid RPC method mode')
  }
  if (typeof handle !== 'function') throw new RpcError('INVALID_ARGUMENT', 'Invalid RPC method handle')
}

/** Validate a method name before loading its definition, then prepare the resulting method once. */
export function prepareRpcMethod(name: string): (definition: unknown) => Readonly<RpcMethod> {
  methodNameLength(name)
  return definition => {
    if (typeof definition !== 'object' || definition === null) {
      throw new RpcError('INVALID_ARGUMENT', 'Expected an RPC method definition with a mode and handle')
    }
    const { mode, handle } = definition as Partial<RpcMethod>
    validateDefinition(mode, handle)
    const method = Object.freeze({ name, mode, handle }) as Readonly<RpcMethod>
    preparedReceivers.set(method, definition)
    return method
  }
}

export type RegisteredMethod = RpcMethod & {
  receiver: object
  active: number
  drained?: Deferred<void>
  unregister: () => Promise<void>
}

export class MethodRegistry {
  #methods = new Map<string, RegisteredMethod>()
  #closed = false

  get(name: string): RegisteredMethod | undefined {
    return this.#methods.get(name)
  }

  register(method: RpcMethod): () => Promise<void> {
    const { name, mode, handle } = method
    const receiver = preparedReceivers.get(method)
    if (!receiver) methodNameLength(name)
    this.#checkRegistration(name)
    if (!receiver) validateDefinition(mode, handle)

    let methods: Map<string, RegisteredMethod> | undefined = this.#methods
    let registration: RegisteredMethod | undefined
    let removed: Promise<void> | undefined
    const unregister = () => {
      if (removed) return removed
      methods?.delete(name)
      methods = undefined
      const active = registration
      registration = undefined
      if (!active?.active) return removed = Promise.resolve()
      active.drained = deferred<void>()
      return removed = active.drained.promise
    }
    const entry = { name, mode, handle, receiver: receiver ?? method, active: 0, unregister } as RegisteredMethod
    registration = entry
    methods.set(name, entry)
    return unregister
  }

  clear(): void {
    this.#closed = true
    for (const method of this.#methods.values()) void method.unregister()
  }

  #checkRegistration(name: string): void {
    if (this.#closed) throw new RpcError('UNAVAILABLE', 'RPC method registry is closed')
    if (this.#methods.has(name)) throw new RpcError('INVALID_ARGUMENT', 'Duplicate RPC method name')
  }
}
