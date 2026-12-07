import { RegistryClient, type RegistryDiscovery } from '@ainess/registry-client'
import { microListenerOwner, type MicroListenerOwner } from './listener.js'

/** Keep the injected discovery capability usable across Registry handoffs. */
export function stableRegistryClient(active: () => RegistryClient, owner?: MicroListenerOwner): RegistryClient {
  const discovery: RegistryDiscovery = {
    register: (request, options) => active().discovery.register(request, options),
    unregister: (request, options) => active().discovery.unregister(request, options),
    list: query => active().discovery.list(query),
    pick: (query, options) => active().discovery.pick(query, options),
  }
  const registry = Object.setPrototypeOf({
    discovery,
    get state() { return active().state },
    get localAddress() { return active().localAddress },
    close: () => active().close(),
  } satisfies Pick<RegistryClient, keyof RegistryClient>, RegistryClient.prototype) as RegistryClient
  if (owner) Object.defineProperty(registry, microListenerOwner, { value: owner })
  return registry
}
