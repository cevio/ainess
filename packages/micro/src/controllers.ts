import { isPromise } from 'node:util/types'
import {
  createFileRouteParser, importModules, scanModules, type FileRouteSegment, type LoadModulesOptions,
} from '@ainess/loader'
import { prepareRpcMethod, RpcError, type RpcMode, type RpcMethod } from '@ainess/rpc'
import { captureFiberScope, watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Context, Inject } from '@deepseek-ai/cordis'

export type MicroControllerDefinition = {
  [Mode in RpcMode]: Omit<Extract<RpcMethod, { mode: Mode }>, 'name'>
}[RpcMode]

export type MicroControllerModule = (ctx: Context) => MicroControllerDefinition

export interface MicroControllersOptions extends Omit<LoadModulesOptions, 'suffix'> {
  prefix?: string
}

export interface MicroControllerDirectoryOptions extends MicroControllersOptions {
  inject?: Inject
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly microControllers: readonly Readonly<RpcMethod>[]
  }
}

export function microControllers({ inject, ...options }: MicroControllerDirectoryOptions) {
  return {
    name: 'micro-controllers',
    inject,
    async apply(ctx: Context) {
      const methods = await loadMicroControllers(ctx, options)
      ctx.provide('microControllers', methods)
    },
  }
}

function controllerError(file: string, cause: unknown): Error {
  const detail = cause instanceof Error ? `: ${cause.message}` : ''
  return new Error(`Failed to load Micro controller ${file}${detail}`, { cause })
}

function methodName(segments: readonly FileRouteSegment[]): string {
  return segments.map((segment) => {
    if (segment.kind !== 'static') throw new TypeError('Micro controller paths must use static segments')
    return segment.value
  }).join('.') || 'index'
}

function synchronousDefinition(value: unknown): unknown {
  if (isPromise(value)) {
    void value.catch(() => {})
    throw new TypeError('A controller factory must return its definition synchronously')
  }
  return value
}

export async function loadMicroControllers(
  ctx: Context,
  { directory, extensions, prefix = '' }: MicroControllersOptions,
): Promise<readonly Readonly<RpcMethod>[]> {
  if (typeof prefix !== 'string' || /^\.|\.\.|\.$|\//.test(prefix)) {
    throw new TypeError('Micro controller prefix must use non-empty dot-separated segments')
  }
  const routePrefix = prefix ? `/${prefix.replaceAll('.', '/')}` : ''
  let parse: ReturnType<typeof createFileRouteParser>
  let rootMethod: { name: string, prepare: ReturnType<typeof prepareRpcMethod> } | undefined
  try {
    parse = createFileRouteParser(routePrefix, 'Micro controller prefix')
    if (prefix) {
      const name = methodName(parse('index', 'Micro controller prefix'))
      rootMethod = { name, prepare: prepareRpcMethod(name) }
    }
  } catch (cause) {
    throw controllerError('prefix', cause)
  }

  const loading = new AbortController()
  const { signal } = loading
  const cancel = () => loading.abort(new RpcError('CANCELLED', 'Micro controller loading cancelled'))
  const { fiber } = ctx
  const owner = fiber.ctx
  const scope = captureFiberScope(ctx)
  const committed = fiber.committed
  const dependencyNames = Object.keys(fiber.inject)
  const dependencyChanged = (name: string) => {
    const expected = committed?.[name]
    // Bound implementations can have undefined values. Compare their identities instead.
    if (!expected || owner.reflect._getImpl(name) !== expected) return true
    try {
      return !!expected.check && !expected.check.call(owner.get(name))
    } catch {
      return true
    }
  }
  const checkLoading = (checkDependencies = false) => {
    if (!signal.aborted && (!scope.isCurrent() || fiber.committed !== committed
      || (checkDependencies && dependencyNames.some(dependencyChanged)))) cancel()
    signal.throwIfAborted()
  }
  checkLoading(true)

  let releasing = false
  const stopPreparing = owner.effect(function* () {
    yield () => {
      if (!releasing) cancel()
    }
    yield watchStartupInterruption(owner, cancel)
    yield owner.on('internal/service', (name) => {
      if (!signal.aborted && Object.hasOwn(fiber.inject, name) && dependencyChanged(name)) cancel()
    })
  }, 'loadMicroControllers.prepare()')

  const methods: Readonly<RpcMethod>[] = []
  try {
    checkLoading()
    const files = await scanModules({ directory, suffix: 'rpc', extensions })
    checkLoading()
    const sources = new Map<string, string>()
    const definitions = files.map(({ stem, relativePath }) => {
      let name: string
      let prepare: ReturnType<typeof prepareRpcMethod>
      try {
        name = methodName(parse(stem, relativePath))
        prepare = name === rootMethod?.name ? rootMethod.prepare : prepareRpcMethod(name)
      } catch (cause) {
        throw controllerError(relativePath, cause)
      }
      const previous = sources.get(name)
      if (previous !== undefined) {
        throw new TypeError(`Duplicate RPC method "${name}" in ${previous} and ${relativePath}`)
      }
      sources.set(name, relativePath)
      return prepare
    })

    const modules = []
    for (const file of files) {
      checkLoading()
      const [module] = await importModules([file], (value) => {
        if (typeof value !== 'function') throw new TypeError('The default export must be a controller factory')
        return value as (ctx: Context) => unknown
      }, signal, { stopWaitingOnAbort: true })
      modules.push(module)
    }
    for (const [index, { file, value: create }] of modules.entries()) {
      checkLoading()
      try {
        methods.push(definitions[index](synchronousDefinition(create(ctx))))
      } catch (cause) {
        throw controllerError(file.relativePath, cause)
      }
    }
  } catch (error) {
    checkLoading(true)
    throw error
  } finally {
    releasing = true
    await stopPreparing()
  }
  // A successful load must still belong to the current scope after releasing the hooks.
  checkLoading(true)
  return methods
}
