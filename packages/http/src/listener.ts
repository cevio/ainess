import { addAbortListener, once } from 'node:events'
import { createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { isPromise } from 'node:util/types'
import { isTimerDelay, maximumTimerDelay } from '@ainess/runtime'
import { isAbortFromSignal } from '@ainess/runtime/abort'
import type { UpgradeTable } from './adapter-access.js'
import { requestSignalStorage } from './request-signal-storage.js'

export type HttpHandler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>

export interface HttpUpgrade {
  readonly request: IncomingMessage
  readonly socket: Duplex
  readonly head: Buffer
  /** Aborted when the listener starts draining. */
  readonly signal: AbortSignal
}

/** Return true synchronously to take ownership of the socket, or false to pass it on. */
export type HttpUpgradeHandler = (upgrade: HttpUpgrade) => boolean

export interface PreparedHttp {
  handle: HttpHandler
  /** Used by the HTTP handler after an unanswered route miss. */
  onRouteMiss?: HttpHandler
  /** Fallback after registered upgrade handlers decline the request. */
  onUpgrade?: HttpUpgradeHandler
  dispose?: () => void | Promise<void>
}

export type HttpPrepare = (
  server: Server, handleHttp: HttpHandler, signal?: AbortSignal,
  bind?: () => Promise<AddressInfo>,
) => PreparedHttp | Promise<PreparedHttp>

export interface HttpListenerOptions {
  port: number
  host?: string
  shutdownTimeoutMs?: number
  prepare?: HttpPrepare
}

function prepareShutdownTimeout(value = 30_000): number {
  if (!isTimerDelay(value, 0)) {
    throw new RangeError(`shutdownTimeoutMs must be an integer from 0 to ${maximumTimerDelay}`)
  }
  return value
}

function bindPreparedMethod<Key extends keyof PreparedHttp>(
  adapter: PreparedHttp | undefined, name: Key,
): PreparedHttp[Key] {
  const method = adapter?.[name]
  if (method === undefined ? name === 'handle' : typeof method !== 'function') {
    throw new TypeError(`Prepared HTTP adapter ${name} must be a function`)
  }
  return (method && ((...args: unknown[]) => Reflect.apply(method, adapter, args))) as PreparedHttp[Key]
}

async function prepareListener(
  prepare: HttpPrepare, server: Server, handleHttp: HttpHandler, signal: AbortSignal,
  bind: () => Promise<AddressInfo>, reportError: (error: unknown) => void,
): Promise<PreparedHttp | undefined> {
  signal.throwIfAborted()
  let interrupted = false
  let subscription: Disposable | undefined
  try {
    return await new Promise((resolve, reject) => {
      subscription = addAbortListener(signal, () => {
        interrupted = true
        resolve(undefined)
      })
      const pending = new Promise<PreparedHttp>(resolve => resolve(prepare(server, handleHttp, signal, bind)))
      void pending.then(async (adapter) => {
        if (interrupted) await bindPreparedMethod(adapter, 'dispose')?.()
        else resolve(adapter)
      }, (error) => {
        if (!interrupted) reject(error)
        else if (!isAbortFromSignal(error, signal)) reportError(error)
      }).catch(reportError)
    })
  } finally {
    subscription?.[Symbol.dispose]()
  }
}

export function createListener(
  options: HttpListenerOptions,
  reportError: (error: unknown) => void,
  upgrades: UpgradeTable,
) {
  const { port, host, prepare } = options
  let shutdownTimeoutMs = prepareShutdownTimeout(options.shutdownTimeoutMs)

  const server = createServer()
  const sockets = new Map<Socket, Set<ServerResponse> | undefined>()
  const upgraded = new Set<Duplex>()
  const shutdown = new AbortController()
  let activeResponses = 0
  let notifyDrained: (() => void) | undefined
  let draining = false
  let ready = false
  let upgradeListening = false
  let refreshingUpgrade = false
  let prepared: PreparedHttp | undefined
  let closing: Promise<void> | undefined

  server.on('connection', (socket) => {
    sockets.set(socket, undefined)
    socket.once('close', () => {
      const queued = sockets.get(socket)
      sockets.delete(socket)
      upgraded.delete(socket)
      if (!queued?.size) return
      for (const response of queued) response.destroy()
      // Older Node releases wait forever for an unassigned response to receive a socket.
      // Give native destroy its close event first, then notify only the stranded responses.
      process.nextTick(() => {
        for (const response of queued) {
          if (!response.closed) response.emit('close')
        }
        queued.clear()
      })
    })
  })

  function rejectUpgrade(socket: Duplex, status: 404 | 503) {
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => {
      socket.destroy()
    })
  }

  function claimedUpgrade(result: unknown): boolean {
    if (typeof result === 'boolean') return result
    if (isPromise(result)) void result.catch(() => {})
    throw new TypeError('HTTP upgrade handlers must return true or false synchronously')
  }

  function dispatchUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on('error', reportError)
    if (!ready || draining) return rejectUpgrade(socket, 503)

    const upgrade = { request, socket, head, signal: shutdown.signal }
    upgraded.add(socket)
    try {
      for (const id of [...upgrades.keys()]) {
        const handle = upgrades.get(id)
        if (handle && claimedUpgrade(handle(upgrade))) return
      }
      upgraded.delete(socket)
      const fallback = prepared?.onUpgrade
      if (fallback && claimedUpgrade(fallback(upgrade))) return
      rejectUpgrade(socket, 404)
    } catch (error) {
      reportError(error)
      socket.destroy()
    }
  }

  server.on('newListener', (event, listener) => {
    if (event !== 'upgrade') return
    const conflict = listener === dispatchUpgrade ? server.listenerCount('upgrade') > 0 : upgradeListening
    if (conflict) {
      throw new Error('Managed HTTP upgrades require exclusive dispatch')
    }
  })

  function refreshUpgrade(preparing = false) {
    if ((!ready && !preparing) || draining || refreshingUpgrade) return
    refreshingUpgrade = true
    try {
      // Node's listener observers can synchronously change the upgrade table.
      while (true) {
        const enabled = preparing || upgrades.size > 0 || Boolean(prepared?.onUpgrade)
        if (enabled === upgradeListening) return
        upgradeListening = enabled
        if (!enabled) {
          server.off('upgrade', dispatchUpgrade)
          continue
        }
        try {
          server.on('upgrade', dispatchUpgrade)
        } catch (error) {
          upgradeListening = false
          throw error
        }
      }
    } finally {
      refreshingUpgrade = false
    }
  }

  async function open(handleHttp: HttpHandler, signal: AbortSignal) {
    server.on('request', async (request, response) => {
      if (!ready || draining) {
        response.writeHead(503, { connection: 'close' }).end()
        return
      }

      if (!response.socket) {
        // A pipelined request can run while the preceding response still owns this socket.
        const queued = sockets.get(request.socket) ?? new Set<ServerResponse>()
        sockets.set(request.socket, queued)
        queued.add(response)
        response.once('socket', () => queued.delete(response))
      }
      const cancellation = new AbortController()
      activeResponses++
      const done = () => {
        response.off('finish', done)
        response.off('close', disconnect)
        if (--activeResponses === 0) notifyDrained?.()
      }
      const disconnect = () => {
        // A reset can end the source and set writableFinished without a response finish event.
        done()
        cancellation.abort()
      }
      response.on('finish', done)
      response.on('close', disconnect)
      try {
        const handle = prepared?.handle ?? handleHttp
        await requestSignalStorage.run(cancellation.signal, () => handle(request, response))
      } catch (error) {
        if (isAbortFromSignal(error, cancellation.signal)) return
        reportError(error)
        if (response.writableEnded || response.destroyed) return
        if (response.headersSent) {
          response.destroy()
          return
        }
        for (const name of response.getHeaderNames()) response.removeHeader(name)
        response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('Internal Server Error')
      }
    })

    let listening: Promise<AddressInfo> | undefined
    const bind = () => listening ??= Promise.resolve().then(async () => {
      signal.throwIfAborted()
      if (!ready) refreshUpgrade(true)
      server.listen({ port, host, signal })
      try {
        await once(server, 'listening', { signal })
      } catch (error) {
        if (isAbortFromSignal(error, signal)) throw signal.reason
        throw error
      }
      server.on('error', reportError)
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected a bound HTTP TCP address')
      return address
    })
    if (prepare) {
      const adapter = await prepareListener(prepare, server, handleHttp, signal, bind, reportError)
      // Own the disposer before examining the handlers so startup failure can drain and then dispose.
      prepared = { handle: handleHttp, dispose: bindPreparedMethod(adapter, 'dispose') }
      if (signal.aborted) return
      prepared.handle = bindPreparedMethod(adapter, 'handle')
      prepared.onRouteMiss = bindPreparedMethod(adapter, 'onRouteMiss')
      prepared.onUpgrade = bindPreparedMethod(adapter, 'onUpgrade')
    }
    if (signal.aborted) return
    ready = true
    refreshUpgrade()
    await bind()
  }

  async function drain() {
    draining = true
    const closed = new Promise<NodeJS.ErrnoException | undefined>((resolve) => server.close(resolve))
    const deadline = setTimeout(() => {
      for (const socket of sockets.keys()) socket.destroy()
    }, shutdownTimeoutMs)

    try {
      shutdown.abort()
      if (activeResponses) {
        await new Promise<void>((resolve) => { notifyDrained = resolve })
      }
      for (const socket of sockets.keys()) {
        if (!upgraded.has(socket)) socket.destroySoon()
      }
      const error = await closed
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') throw error
    } finally {
      clearTimeout(deadline)
    }
  }

  return {
    address: () => ready ? server.address() : null,
    open,
    refreshUpgrade,
    get onRouteMiss() {
      return prepared?.onRouteMiss
    },
    setShutdownTimeout(value?: number) {
      shutdownTimeoutMs = prepareShutdownTimeout(value)
    },
    close() {
      return closing ??= drain().finally(() => prepared?.dispose?.())
    },
  }
}
