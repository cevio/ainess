type ClientModule = Readonly<Record<string, unknown>>

export type RscClientModuleLoader = (id: string) => ClientModule | PromiseLike<ClientModule>
export type RscFlightMode = 'development' | 'production'

export function cacheModuleLoader(loadModule: RscClientModuleLoader): RscClientModuleLoader {
  const modules = new Map<string, Promise<ClientModule>>()
  return id => {
    let pending = modules.get(id)
    if (!pending) {
      // Flight marks this promise when its module is ready, then reads it again.
      pending = Promise.resolve().then(() => loadModule(id)).catch(error => {
        modules.delete(id)
        throw error
      })
      modules.set(id, pending)
    }
    return pending
  }
}
