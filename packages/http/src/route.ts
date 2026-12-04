import type findMyWay from 'find-my-way'
import type { HttpMethod, HttpRouteMiddleware } from './index.js'

// Controllers can load through a separate installation of this package.
export const registerRoute = Symbol.for('@ainess/http/register-route/v2')

export type HttpRouter = findMyWay.Instance<findMyWay.HTTPVersion.V1>

type Next = () => Promise<unknown>
type Middleware<Context> = (context: Context, next: Next) => unknown

export function composeMiddleware<Context>(middlewares: readonly Middleware<Context>[]): Middleware<Context> {
  return (context, next) => {
    let last = -1
    async function dispatch(index: number): Promise<unknown> {
      if (index <= last) throw new Error('next() called multiple times')
      last = index
      const middleware = middlewares[index]
      return middleware ? middleware(context, () => dispatch(index + 1)) : next()
    }
    return dispatch(0)
  }
}

export function prepareRouteHandler(method: HttpMethod, middleware: HttpRouteMiddleware[]): HttpRouteMiddleware {
  if (typeof method !== 'string') throw new TypeError('An HTTP route must use one method')
  if (!middleware.length) throw new TypeError('An HTTP route requires at least one middleware')
  for (const handler of middleware) {
    if (typeof handler !== 'function') throw new TypeError('Middleware must be composed of functions!')
  }
  return composeMiddleware(middleware)
}

export function resolveLiteralHttpPath(
  router: HttpRouter, method: HttpMethod, path: string,
): string {
  if (!path.includes('%') || /;|%(?:2f|3b|5c)/i.test(path)) return path
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    return path
  }
  const pattern = escapeLiteralHttpPath(decoded)
  const matches = (method: HttpMethod) => router.findRoute(method, pattern)?.store.encodedLiteral
  return matches(method) || (method === 'HEAD' && matches('GET')) ? encodeURI(decoded) : path
}

export function escapeLiteralHttpPath(path: string): string {
  return path.replaceAll(':', '::')
}

interface RegisteredRoute {
  handle: HttpRouteMiddleware
  catchAll?: { name: string; depth: number }
  encodedLiteral: boolean
}

export interface RouteOptions {
  catchAllName?: string
  encodedLiteral?: boolean
}

type MatchedRoute = Omit<findMyWay.FindResult<findMyWay.HTTPVersion.V1>, 'store'> & { store: RegisteredRoute }

const allFileRoutes = { fileCatchAllDepth: Infinity }
const fileCatchAll: findMyWay.ConstraintStrategy<findMyWay.HTTPVersion.V1> = {
  name: 'fileCatchAllDepth',
  deriveConstraint: () => 'Infinity',
  storage() {
    let depth = Infinity
    let handler: findMyWay.Handler<findMyWay.HTTPVersion.V1> | null = null
    return {
      get(maxDepth) {
        return Number(maxDepth) >= depth ? handler : null
      },
      set(value, match) {
        depth = Number(value)
        handler = match
      },
    }
  },
}

function wildcardDepth(path: string): number {
  return path.split('/').filter(Boolean).length - 1
}

export function registerHttpRoute(
  router: HttpRouter,
  method: HttpMethod,
  path: string,
  handle: HttpRouteMiddleware,
  { catchAllName, encodedLiteral = false }: RouteOptions = {},
): () => void {
  const catchAll = catchAllName ? { name: catchAllName, depth: wildcardDepth(path) } : undefined
  const hasFileCatchAll = router.hasConstraintStrategy(fileCatchAll.name)
  if (catchAll || (hasFileCatchAll && path.includes('*'))) {
    // Keep a wildcard's route key exclusive across explicit routes and file routes.
    const conflicting = catchAll ? undefined : { fileCatchAllDepth: wildcardDepth(path) }
    if (router.hasRoute(method, path, conflicting)) {
      throw new Error(`Method '${method}' already declared for route '${path}'`)
    }
  }
  if (catchAll && !hasFileCatchAll) router.addConstraintStrategy(fileCatchAll)

  const constraints = catchAll && { fileCatchAllDepth: catchAll.depth }
  const store: RegisteredRoute = { handle, catchAll, encodedLiteral }
  router.on(method, path, { constraints }, () => {}, store)
  return () => router.off(method, path, constraints)
}

export function findRoute(router: HttpRouter, method: HttpMethod, path: string): MatchedRoute | null {
  const constraints = router.hasConstraintStrategy(fileCatchAll.name) ? allFileRoutes : undefined
  let route = router.find(method, path, constraints) as MatchedRoute | null
  if (route?.store.catchAll && !route.params['*']) {
    // An empty wildcard consumes no path after its prefix. A shallower wildcard still consumes that path.
    route = router.find(method, path, { fileCatchAllDepth: route.store.catchAll.depth - 1 }) as MatchedRoute | null
  }
  if (route?.store.catchAll) {
    route.params[route.store.catchAll.name] = route.params['*']
    delete route.params['*']
  }
  return route
}
