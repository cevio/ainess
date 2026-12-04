import { isPromise } from 'node:util/types'
import {
  createFileRouteParser, importModules, scanModules, type FileRouteSegment, type LoadModulesOptions,
} from '@ainess/loader'
import { captureFiberScope, normalizeInject, watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { HttpMethod, HttpRouteMiddleware } from './index.js'
import { composeMiddleware, registerRoute } from './route.js'

export interface HttpControllerDefinition {
  readonly method: HttpMethod
  readonly middlewares: readonly [HttpRouteMiddleware, ...HttpRouteMiddleware[]]
}

export type HttpControllerModule = (
  ctx: Context,
) => HttpControllerDefinition | readonly [HttpControllerDefinition, ...HttpControllerDefinition[]]

export interface HttpControllersOptions extends Omit<LoadModulesOptions, 'suffix'> {
  prefix?: string
}

export interface HttpControllerDirectoryOptions extends HttpControllersOptions {
  inject?: readonly string[]
}

export function httpControllers({ inject, ...options }: HttpControllerDirectoryOptions) {
  const dependencies = ['http', ...normalizeInject(inject, 'Controller inject')]
  return {
    name: 'http-controllers',
    inject: dependencies,
    apply: (ctx: Context) => loadHttpControllers(ctx, options),
  }
}

function controllerError(file: string, cause: unknown): Error {
  const detail = cause instanceof Error ? `: ${cause.message}` : ''
  return new Error(`Failed to load HTTP controller ${file}${detail}`, { cause })
}

/** Projects a Controller file stem to HTTP route syntax. */
export function resolveHttpFileRoute(stem: string, { prefix, source }: { prefix?: string; source?: string } = {}) {
  return projectHttpFileRoute(createFileRouteParser(prefix, source)(stem, source))
}

function projectHttpFileRoute(segments: readonly FileRouteSegment[]) {
  const path = '/' + segments.map(segment => {
    if (segment.kind === 'static') return segment.value
    if (segment.kind === 'parameter') return `:${segment.name}`
    return '*'
  }).join('/')
  const last = segments.at(-1)
  return { path, catchAllName: last?.kind === 'catch-all' ? last.name : undefined }
}

export async function loadHttpControllers(
  ctx: Context,
  { directory, extensions, prefix = '' }: HttpControllersOptions,
): Promise<void> {
  const parseRoute = createFileRouteParser(prefix, 'HTTP controller prefix')
  const loading = new AbortController()
  const { signal } = loading
  const scope = captureFiberScope(ctx)
  const stopPreparing = ctx.effect(function* () {
    yield () => loading.abort()
    yield watchStartupInterruption(ctx, () => loading.abort())
    yield ctx.on('internal/service', (name) => {
      if ((name === 'http' || Object.hasOwn(ctx.fiber.inject, name)) && ctx.get(name) === undefined) {
        loading.abort()
      }
    })
  }, 'loadHttpControllers.prepare()')
  const isCancelled = () => {
    if (!scope.isCurrent()) loading.abort()
    return signal.aborted
  }

  try {
    const files = await scanModules({ directory, suffix: 'controller', extensions })
    if (isCancelled()) return

    const fileRoutes = files.map(file => projectHttpFileRoute(parseRoute(file.stem, file.relativePath)))

    const modules = await importModules(files, (value) => {
      isCancelled()
      signal.throwIfAborted()
      if (typeof value !== 'function') throw new TypeError('The default export must be a controller factory')
      return value as (ctx: Context) => unknown
    }, signal, { stopWaitingOnAbort: true })
    const routes: {
      file: string
      path: string
      method: HttpMethod
      handle: HttpRouteMiddleware
      catchAllName?: string
    }[] = []
    for (const [index, { file, value: create }] of modules.entries()) {
      if (isCancelled()) return
      const { path, catchAllName } = fileRoutes[index]
      try {
        const result = create(ctx)
        if (isPromise(result)) {
          void result.catch(() => {})
          throw new TypeError('A controller factory must return its definitions synchronously')
        }
        const definitions: readonly unknown[] = Array.isArray(result) ? result : [result]
        if (!definitions.length) throw new TypeError('The factory must return at least one controller')

        for (const definition of definitions) {
          if (typeof definition !== 'object' || definition === null) {
            throw new TypeError('A controller must specify one HTTP method')
          }
          const { method, middlewares: middleware } = definition as { method?: unknown; middlewares?: unknown }
          if (typeof method !== 'string') throw new TypeError('A controller must specify one HTTP method')
          const middlewares = Array.isArray(middleware) ? [...middleware] : []
          if (!middlewares.length || middlewares.some(fn => typeof fn !== 'function')) {
            throw new TypeError('A controller must provide a non-empty list of middleware functions')
          }
          routes.push({
            path,
            file: file.relativePath,
            method: method as HttpMethod,
            handle: composeMiddleware(middlewares as HttpRouteMiddleware[]),
            catchAllName,
          })
        }
      } catch (cause) {
        throw controllerError(file.relativePath, cause)
      }
    }

    if (!routes.length || isCancelled()) return
    ctx.effect(function* () {
      for (const { file, method, path, handle, catchAllName } of routes) {
        try {
          yield ctx.http[registerRoute](method, path, handle, { catchAllName })
        } catch (cause) {
          throw controllerError(file, cause)
        }
      }
    }, 'loadHttpControllers()')
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error
  } finally {
    await stopPreparing()
  }
}
