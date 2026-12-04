import { isPromise } from 'node:util/types'
import {
  createFileRouteParser, importModules, scanModules, type FileRouteSegment, type LoadModulesOptions, type ModuleFile,
} from '@ainess/loader'
import { captureFiberScope, normalizeInject, watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { registerRoute } from './route.js'
import type { WebSocketRoute } from './types.js'

export type WebSocketRouteModule<State = undefined> = (ctx: Context) => WebSocketRoute<State>

export interface WebSocketRoutesOptions extends Omit<LoadModulesOptions, 'suffix'> {
  prefix?: string
}

export interface WebSocketRouteDirectoryOptions extends WebSocketRoutesOptions {
  inject?: readonly string[]
}

export function websocketRoutes({ inject, ...options }: WebSocketRouteDirectoryOptions) {
  const names = ['websocket', ...normalizeInject(inject, 'WebSocket route inject')]
  return {
    name: 'websocket-routes',
    inject: [...new Set(names)],
    apply: (ctx: Context) => loadWebSocketRoutes(ctx, options),
  }
}

function sourceError(file: string, cause: unknown): Error {
  const detail = cause instanceof Error ? `: ${cause.message}` : ''
  return new Error(`Failed to load WebSocket route ${file}${detail}`, { cause })
}

function encodePath(parts: readonly FileRouteSegment[]): string {
  if (parts.length === 0) return ''
  const url = new URL('ws://localhost')
  url.pathname = '/' + parts.map((segment) => {
    if (segment.kind !== 'static') throw new TypeError('WebSocket file routes must use static path segments')
    if (/^(?:\.|%2e){1,2}$/i.test(segment.value)) {
      throw new TypeError('WebSocket file routes cannot contain an encoded dot segment')
    }
    if (/[\u0000-\u001f\u007f]/u.test(segment.value)) {
      throw new TypeError('WebSocket file routes cannot contain control characters')
    }
    return segment.value
  }).join('/')
  return url.pathname
}

export async function loadWebSocketRoutes(
  ctx: Context,
  { directory, extensions, prefix = '' }: WebSocketRoutesOptions,
): Promise<void> {
  let encodedPrefix: string
  try {
    encodedPrefix = encodePath(createFileRouteParser(prefix, 'prefix')('index', 'prefix'))
  } catch (cause) {
    throw sourceError('prefix', cause)
  }
  const parseRoute = createFileRouteParser()

  const { fiber } = ctx
  const loading = new AbortController()
  const { signal } = loading
  const cancel = () => loading.abort()
  const scope = captureFiberScope(ctx)
  const dependencies = new Map(['websocket', ...Object.keys(fiber.inject)].map(name => {
    return [name, ctx.reflect._getImpl(name)] as const
  }))
  if (!dependencies.get('websocket')) throw new Error('WebSocket route loading requires the websocket service')

  function check() {
    if (!scope.isCurrent()) cancel()
    for (const [name, binding] of dependencies) {
      if (ctx.reflect._getImpl(name) !== binding) cancel()
    }
    signal.throwIfAborted()
  }

  const stopWatching = ctx.effect(function* () {
    yield cancel
    yield watchStartupInterruption(ctx, cancel)
    yield ctx.on('internal/service', (name) => {
      if (dependencies.has(name) && ctx.reflect._getImpl(name) !== dependencies.get(name)) cancel()
    })
  }, 'loadWebSocketRoutes.prepare()')

  try {
    check()
    const files = await scanModules({ directory, suffix: 'ws', extensions })
    check()
    const filesByPath = new Map<string, ModuleFile>()
    for (const file of files) {
      const { stem, relativePath } = file
      let path: string
      try {
        path = encodedPrefix + encodePath(parseRoute(stem, relativePath)) || '/'
      } catch (cause) {
        throw sourceError(relativePath, cause)
      }
      const previous = filesByPath.get(path)
      if (previous) {
        throw new Error(`Duplicate WebSocket route ${path} in ${previous.relativePath} and ${relativePath}`)
      }
      filesByPath.set(path, file)
    }

    const modules = []
    for (const [path, file] of filesByPath) {
      check()
      const [module] = await importModules([file], (value) => {
        if (typeof value !== 'function') throw new TypeError('The default export must be a WebSocket route factory')
        return value as WebSocketRouteModule
      }, signal, { stopWaitingOnAbort: true })
      modules.push({ path, file: file.relativePath, factory: module.value })
    }
    const routes = modules.map(({ path, file, factory }) => {
      check()
      try {
        const endpoint = factory(ctx)
        const promise = isPromise(endpoint)
        if (promise) void endpoint.catch(() => {})
        if (promise || typeof (endpoint as { then?: unknown } | null)?.then === 'function') {
          throw new TypeError('A WebSocket route factory must return an endpoint synchronously')
        }
        return { path, file, endpoint }
      } catch (cause) {
        throw sourceError(file, cause)
      }
    })
    check()
    if (!routes.length) return
    ctx.effect(function* () {
      for (const { file, path, endpoint } of routes) {
        check()
        try {
          yield ctx.websocket[registerRoute](path, endpoint)
        } catch (cause) {
          throw sourceError(file, cause)
        }
      }
      check()
    }, 'loadWebSocketRoutes()')
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error
  } finally {
    await stopWatching()
  }
}
