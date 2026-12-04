import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { relative, resolve } from 'node:path'
import { isPromise } from 'node:util/types'
import type { HttpHandler, HttpPrepare, HttpUpgradeHandler } from '@ainess/http'
import nextModule from 'next'
import { RouterServerContextSymbol, routerServerGlobal } from 'next/dist/server/lib/router-utils/router-server-context.js'
import { normalizedAssetPrefix } from 'next/dist/shared/lib/normalized-asset-prefix.js'

// Next's public CommonJS entry is callable. Its declarations re-export a default.
const next = nextModule as unknown as typeof nextModule.default
const apiPrefixPattern = /^\/(?:[A-Za-z0-9_~-]+(?:\/[A-Za-z0-9_~-]+)*)$/
const projectClaims = Symbol.for('@ainess/http-next/project-claims/v1')
const hostProcess = process as typeof process & { [projectClaims]?: Set<string> }
const claimedProjects = hostProcess[projectClaims] ??= new Set<string>()

interface NextProjectOptions {
  dir?: string
  dev?: boolean
  publicOrigin?: string
  /** Explicitly forward a WebSocket request covered by the application's Next rewrites. */
  shouldForwardUpgrade?: (request: IncomingMessage) => boolean
}

export interface HttpNextOptions extends NextProjectOptions {
  routing?: 'prefix'
  apiPrefix: string
}

export interface HttpNextKoaFirstOptions extends NextProjectOptions {
  routing: 'koa-first'
  apiPrefix?: never
}

function resolveHmrPath(dir: string): string {
  // Use the same loaded project configuration and asset prefix as Next's native Upgrade router.
  const project = routerServerGlobal[RouterServerContextSymbol]?.[relative(process.cwd(), dir)]
  if (!project?.nextConfig || !project.getAssetPrefix) {
    throw new Error('Unable to determine the Next.js development HMR path')
  }
  const assetPrefix = project.getAssetPrefix()
  const prefix = assetPrefix ? normalizedAssetPrefix(assetPrefix) : project.nextConfig.basePath
  const absolute = URL.parse(prefix)
  return `${absolute ? absolute.pathname.replace(/\/$/, '') : prefix}/_next/hmr`
}

export function httpNext(options: HttpNextOptions | HttpNextKoaFirstOptions): HttpPrepare {
  const {
    dir = process.cwd(), dev = process.env.NODE_ENV === 'development', routing = 'prefix', apiPrefix,
    publicOrigin, shouldForwardUpgrade,
  } = options
  if (routing !== 'prefix' && routing !== 'koa-first') {
    throw new TypeError('Unsupported HTTP Next.js routing mode')
  }
  if (routing === 'prefix' && (typeof apiPrefix !== 'string' || !apiPrefixPattern.test(apiPrefix))) {
    throw new TypeError('apiPrefix must contain one or more URL path segments, without a trailing slash')
  }
  if (routing === 'koa-first' && apiPrefix !== undefined) {
    throw new TypeError('apiPrefix can only be used with prefix routing')
  }
  if (shouldForwardUpgrade !== undefined && typeof shouldForwardUpgrade !== 'function') {
    throw new TypeError('shouldForwardUpgrade must be a function')
  }
  const origin = publicOrigin !== undefined ? parsePublicOrigin(publicOrigin) : undefined

  return async (server, handleHttp, signal, bind) => {
    signal?.throwIfAborted()
    const projectDir = resolve(dir)
    if (claimedProjects.has(projectDir)) {
      throw new Error(`Next.js project ${JSON.stringify(projectDir)} already has an initialization in this process. `
        + 'Start a new process to restart Next.js.')
    }
    claimedProjects.add(projectDir)
    let app: ReturnType<typeof next> | undefined
    let initialized = false
    try {
      let address: AddressInfo | null | undefined
      if (bind) address = await bind()
      else if (!origin) {
        const bound = server.address()
        if (typeof bound !== 'string') address = bound
      }
      signal?.throwIfAborted()
      const host = address?.address
      const hostname = origin?.hostname ?? (host === '0.0.0.0' || host === '::' ? 'localhost' : host)
      const port = origin ? Number(origin.port || (origin.protocol === 'https:' ? 443 : 80)) : address?.port
      // Next registers its own upgrade listener on the supplied server on the first Next request.
      const upgrades = createServer()
      app = next({ dir: projectDir, dev, hostname, port, httpServer: upgrades })
      await app.prepare()
      // Next retains the render server for this resolved directory after close().
      initialized = true
      signal?.throwIfAborted()
      const nativeHandler = app.getRequestHandler()
      const protocol = origin ? origin.protocol.slice(0, -1) : address ? 'http' : undefined
      const handleNext: HttpHandler = (request, response) => {
        if (protocol) request.headers['x-forwarded-proto'] = protocol
        if (origin) {
          request.headers['x-forwarded-host'] = origin.host
          request.headers['x-forwarded-port'] = String(port)
        }
        return nativeHandler(request, response)
      }
      const hmrPath = dev ? resolveHmrPath(projectDir) : undefined
      const onUpgrade: HttpUpgradeHandler = ({ request, socket, head }) => {
        if (request.headers.upgrade?.toLowerCase() !== 'websocket' || !upgrades.listenerCount('upgrade')) return false
        const hmr = hmrPath !== undefined && request.url?.split('?', 1)[0] === hmrPath
        if (!hmr) {
          const forward: unknown = shouldForwardUpgrade ? shouldForwardUpgrade(request) : false
          if (typeof forward !== 'boolean') {
            if (isPromise(forward)) void forward.catch(() => {})
            throw new TypeError('shouldForwardUpgrade must return a boolean synchronously')
          }
          if (!forward) return false
        }
        upgrades.emit('upgrade', request, socket, head)
        return true
      }
      const dispose = app.close.bind(app)
      if (routing === 'koa-first') return { handle: handleHttp, onRouteMiss: handleNext, onUpgrade, dispose }

      const apiPath = `${apiPrefix}/`
      return {
        handle(request, response) {
          const path = request.url?.match(/^(?:https?:\/\/[^/?#]+)?(\/[^?#]*)/i)?.[1]
          if (path === apiPrefix || path?.startsWith(apiPath)) return handleHttp(request, response)
          return handleNext(request, response)
        },
        onUpgrade,
        dispose,
      }
    } catch (error) {
      try {
        if (app) await app.close()
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Next.js startup and cleanup failed', { cause: error })
      }
      throw error
    } finally {
      if (!initialized) claimedProjects.delete(projectDir)
    }
  }
}

function parsePublicOrigin(value: string): URL {
  const origin = typeof value === 'string' ? URL.parse(value) : null
  if (!origin || (origin.protocol !== 'http:' && origin.protocol !== 'https:') || origin.port === '0'
    || origin.href !== origin.origin + '/') {
    throw new TypeError('publicOrigin must be an absolute HTTP or HTTPS origin')
  }
  return origin
}
