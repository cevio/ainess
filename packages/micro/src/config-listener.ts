import type { RegistryClient } from '@ainess/registry-client'
import { parseRegistration, prepareRegistryRegistration } from '@ainess/registry-shared'
import type { RegistrationRequest } from '@ainess/registry-shared'
import { rpcAddressKey } from '@ainess/rpc'
import type { RpcMethod } from '@ainess/rpc'
import { openMicroEndpoint, type MicroListenerOptions } from './listener.js'
import { isMicroCancellation } from './registry-errors.js'

export interface MicroSource {
  registry: RegistryClient
  services?: RegistrationRequest['services']
  methods: readonly RpcMethod[]
}

export function checkMicroCancellation(error: unknown, signal: AbortSignal): void {
  if (isMicroCancellation(error, signal)) throw signal.reason
}

export interface ConfiguredMicroSource {
  update(options: MicroListenerOptions | undefined, signal: AbortSignal, commit?: () => void): Promise<void>
  dispose(): Promise<void>
}

type Endpoint = Awaited<ReturnType<typeof openMicroEndpoint>>
type Dispose = () => Promise<void>

interface Claim {
  registry: RegistryClient
  request: RegistrationRequest
}

interface MethodTable {
  endpoint: Endpoint
  methods: readonly RpcMethod[]
  unregister: readonly Dispose[]
}

interface Binding extends MethodTable {
  claim: Claim
}

async function withdraw(claim: Claim, services = claim.request.services): Promise<void> {
  if (services.length) await claim.registry.discovery.unregister({ ...claim.request, services })
}

async function stageClaim(
  endpoint: Endpoint, registry: RegistryClient, services: RegistrationRequest['services'],
  signal: AbortSignal, previous?: Claim,
) {
  const address = await endpoint.endpointFor(registry)
  const request = parseRegistration({ ...address, services })
  const sharedOwner = previous?.registry === registry && rpcAddressKey(previous.request) === rpcAddressKey(address)
  const confirmed = sharedOwner ? new Set(previous.request.services) : undefined
  const additions = request.services.filter(id => !confirmed?.has(id))
  const desired = new Set(request.services)
  const removals = previous?.request.services.filter(id => !sharedOwner || !desired.has(id))
  const claim: Claim = { registry, request }
  signal.throwIfAborted()
  let registered: readonly string[] = []
  try {
    if (additions.length) {
      const result = await registry.discovery.register(prepareRegistryRegistration({ ...request, services: additions }),
        { queueSignal: signal })
      registered = result.registered
    }
    signal.throwIfAborted()
  } catch (error) {
    await withdraw(claim, registered)
    throw error
  }
  return {
    claim,
    rollback: () => withdraw(claim, registered),
    retire: () => previous && removals?.length ? withdraw(previous, removals) : Promise.resolve(),
  }
}

async function closeBinding(binding: Binding): Promise<void> {
  try {
    await withdraw(binding.claim)
  } finally {
    await binding.endpoint.server.close()
  }
}

interface ListenerUpdate {
  check(): void
  commit(): { drain: Promise<unknown>, retire: Promise<void> }
  rollback(): Promise<void>
}

function installMethods(table: MethodTable, methods: readonly RpcMethod[]): Promise<unknown> {
  if (table.methods === methods) return Promise.resolve()
  // Unregister releases each name synchronously and waits for its active calls.
  const drain = Promise.all(table.unregister.map(dispose => dispose()))
  table.unregister = methods.map(method => table.endpoint.server.register(method))
  table.methods = methods
  return drain
}

export class ConfiguredMicroListener {
  #options: MicroListenerOptions
  #binding: Binding | undefined
  #lifetime = new AbortController()

  constructor(options: MicroListenerOptions) {
    this.#options = options
  }

  async prepare(source: MicroSource, input: AbortSignal, options = this.#options): Promise<ListenerUpdate> {
    const signal = AbortSignal.any([input, this.#lifetime.signal])
    const previous = this.#binding
    const services = source.services ?? options.services ?? (previous ? [] : undefined)
    if (services === undefined) throw new TypeError('micro.services is required to start a Micro listener')
    const port = options.port ?? 0
    const sameAddress = previous && options.host === this.#options.host
      && (port === (this.#options.port ?? 0) || port === previous.endpoint.address.port)
    const { onPeer } = options
    let published = false
    const endpoint = sameAddress ? previous.endpoint : await openMicroEndpoint({
      ...options, registry: source.registry, signal,
      onPeer(peer) {
        // Registry may advertise the address while its acknowledgement is in flight.
        if (!published) return peer.close()
        return onPeer?.(peer)
      },
    }).catch((error: unknown) => {
      checkMicroCancellation(error, signal)
      throw error
    })
    try {
      const methods = source.methods
      const table: MethodTable = sameAddress ? previous : {
        endpoint, methods, unregister: methods.map(method => endpoint.server.register(method)),
      }
      const registry = await stageClaim(
        endpoint, source.registry, services, signal, sameAddress ? previous.claim : undefined,
      )
      return {
        check: () => signal.throwIfAborted(),
        commit: () => {
          endpoint.server.setKeepAliveInitialDelay(options.keepAliveInitialDelayMs)
          const drain = installMethods(table, source.methods)
          this.#binding = { ...table, claim: registry.claim }
          this.#options = options
          published = true
          const retire = previous && !sameAddress ? closeBinding(previous) : registry.retire()
          return { drain, retire }
        },
        async rollback() {
          try {
            await registry.rollback()
          } finally {
            if (!sameAddress) await endpoint.server.close()
          }
        },
      }
    } catch (error) {
      if (!sameAddress) await endpoint.server.close()
      checkMicroCancellation(error, signal)
      throw error
    }
  }

  interrupt(): void {
    this.#lifetime.abort()
  }

  replaceMethods(methods: readonly RpcMethod[]): Promise<unknown> {
    return this.#binding ? installMethods(this.#binding, methods) : Promise.resolve()
  }

  async close(): Promise<void> {
    this.interrupt()
    const current = this.#binding
    this.#binding = undefined
    if (current) await closeBinding(current)
  }
}

export function serialMicroChanges() {
  let pending: Promise<unknown> = Promise.resolve()
  return function enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    const task = pending.then(operation)
    pending = task.catch(() => {})
    return task
  }
}
