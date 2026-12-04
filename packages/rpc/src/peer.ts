import { createConnection } from 'node:net'
import type { Socket } from 'node:net'
import { isTimerDelay } from '@ainess/runtime'
import { observeAbort } from './abort.js'
import { InvalidRpcDialAddress, prepareRpcDialAddress } from './address.js'
import { deferred } from './deferred.js'
import { IncomingCalls } from './incoming.js'
import { MethodRegistry } from './methods.js'
import { HANDSHAKE_TIMEOUT_MS, handshakeTimedOut, MessageModem, resolveKeepAliveInitialDelay } from './modem.js'
import { OutgoingCalls, type RpcResponseIterator } from './outgoing.js'
import { RpcError } from './types.js'
import type { Bytes, RpcAddress, RpcCallOptions, RpcCloseInfo, RpcCloseReason, RpcMethod } from './types.js'
import { LIMITS, MAX_CALL_ID } from './wire.js'

export interface RpcPeerOptions {
  signal?: AbortSignal
  methods?: readonly RpcMethod[]
  keepAliveInitialDelayMs?: number
  defaultTimeoutMs?: number
}

function cancelled(signal: AbortSignal): RpcError {
  return new RpcError('CANCELLED', 'RPC connection cancelled', { cause: signal.reason })
}

export class RpcPeer {
  readonly localAddress: string | undefined
  #modem: MessageModem
  #incoming: IncomingCalls
  #outgoing: OutgoingCalls
  #closeInfo: RpcCloseInfo | undefined
  #closeListeners: Set<(info: RpcCloseInfo) => void> | undefined

  private constructor(
    socket: Socket,
    role: 'dialer' | 'acceptor',
    private readonly methods: MethodRegistry,
    keepAliveInitialDelayMs: number,
    { helloDeadline, sharedMethods, onPeer, onClose, defaultTimeoutMs }: {
      helloDeadline?: number
      sharedMethods?: MethodRegistry
      onPeer?: (peer: RpcPeer) => void
      onClose?: () => void
      defaultTimeoutMs?: number
    },
  ) {
    this.localAddress = socket.localAddress
    this.#modem = new MessageModem(socket, role, (frame, release) => {
      const calls = this.#modem.isLocal(frame.id) ? this.#outgoing : this.#incoming
      calls.receive(frame, release)
    }, (error, reason) => {
      // Queue close listeners before failure observers can schedule replacement calls.
      this.#notifyClose(error, reason)
      this.methods.clear()
      this.#outgoing.closed(error)
      this.#incoming.closed(error)
      onClose?.()
    }, onPeer && (() => this.#notify(onPeer)), keepAliveInitialDelayMs, helloDeadline)
    this.#incoming = new IncomingCalls(this.#modem, this, methods, sharedMethods)
    this.#outgoing = new OutgoingCalls(this.#modem, defaultTimeoutMs)
  }

  static async connect(address: RpcAddress, options?: RpcPeerOptions): Promise<RpcPeer> {
    const signal = options?.signal
    if (signal?.aborted) throw cancelled(signal)
    const defaultTimeoutMs = options?.defaultTimeoutMs
    if (defaultTimeoutMs !== undefined && !isTimerDelay(defaultTimeoutMs)) {
      throw new RangeError('RPC defaultTimeoutMs must be an integer from 1 to 2147483647')
    }
    const keepAliveInitialDelayMs = resolveKeepAliveInitialDelay(options?.keepAliveInitialDelayMs)
    let methods: MethodRegistry | undefined
    for (const method of options?.methods ?? []) (methods ??= new MethodRegistry()).register(method)

    let target: Readonly<RpcAddress>
    try {
      target = prepareRpcDialAddress(address)
    } catch (cause) {
      if (!(cause instanceof InvalidRpcDialAddress)) throw cause
      throw new RpcError('INVALID_ARGUMENT', cause.message, { cause })
    }
    if (signal?.aborted) throw cancelled(signal)
    const helloDeadline = performance.now() + HANDSHAKE_TIMEOUT_MS
    const socketOptions = { ...target, highWaterMark: LIMITS.callWindow }
    const socket = createConnection(socketOptions)
    const connected = deferred<void>()
    const closed = deferred<void>()
    let dialError: RpcError | undefined
    let peer: RpcPeer | undefined
    let disposeAbort: (() => void) | undefined
    const failDial = (error: RpcError) => {
      dialError ??= error
      connected.resolve()
    }
    const onConnect = () => connected.resolve()
    const onError = (cause: Error) => failDial(new RpcError('UNAVAILABLE', cause.message, { cause }))
    const disconnected = () => new RpcError('UNAVAILABLE', 'RPC peer disconnected')
    const onClose = () => {
      if (!dialError) failDial(disconnected())
      closed.resolve()
    }
    const detach = () => {
      socket.off('connect', onConnect)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const stop = (error: RpcError, reason: RpcCloseReason = 'error') => {
      if (peer) {
        void peer.#modem.close(error, reason)
        return
      }
      failDial(error)
      socket.destroy()
    }
    socket.once('connect', onConnect)
    socket.on('error', onError)
    socket.once('close', onClose)
    const deadline = setTimeout(
      () => stop(handshakeTimedOut()),
      HANDSHAKE_TIMEOUT_MS,
    ).unref()

    try {
      if (signal) disposeAbort = observeAbort(signal, () => stop(cancelled(signal), 'local'))
      await connected.promise
      if (dialError) throw dialError
      if (signal?.aborted) throw cancelled(signal)
      if (socket.destroyed) throw disconnected()
      if (performance.now() >= helloDeadline) throw handshakeTimedOut()
      peer = new RpcPeer(socket, 'dialer', methods ?? new MethodRegistry(), keepAliveInitialDelayMs, {
        helloDeadline, defaultTimeoutMs,
      })
      detach()
      await peer.#modem.ready
      if (signal?.aborted) throw cancelled(signal)
      if (peer.#modem.failure) throw peer.#modem.failure
      return peer
    } catch (error) {
      if (peer) await peer.close()
      else {
        socket.destroy()
        await closed.promise
      }
      throw error
    } finally {
      clearTimeout(deadline)
      if (!peer) detach()
      disposeAbort?.()
    }
  }

  /** @internal */
  static accept(
    socket: Socket,
    sharedMethods: MethodRegistry,
    keepAliveInitialDelayMs: number,
    onPeer: ((peer: RpcPeer) => void) | undefined,
    onClose: () => void,
  ): RpcPeer {
    return new RpcPeer(socket, 'acceptor', new MethodRegistry(), keepAliveInitialDelayMs, {
      sharedMethods, onPeer, onClose,
    })
  }

  get remainingOutgoingCallIds(): number {
    if (this.#modem.failure) return 0
    return Math.floor((MAX_CALL_ID - this.#modem.nextCallId) / 2) + 1
  }

  register(method: RpcMethod): () => Promise<void> {
    if (this.#modem.failure) throw this.#modem.failure
    return this.methods.register(method)
  }

  request(name: string, options?: RpcCallOptions): Promise<Bytes>
  request(name: string, data: Bytes | undefined, options?: RpcCallOptions): Promise<Bytes>
  request(name: string, dataOrOptions?: Bytes | RpcCallOptions, options?: RpcCallOptions): Promise<Bytes> {
    return this.#outgoing.request(name, dataOrOptions, options)
  }

  stream(name: string, options?: RpcCallOptions): RpcResponseIterator
  stream(name: string, data: Bytes | undefined, options?: RpcCallOptions): RpcResponseIterator
  stream(name: string, dataOrOptions?: Bytes | RpcCallOptions, options?: RpcCallOptions): RpcResponseIterator {
    return this.#outgoing.stream(name, dataOrOptions, options)
  }

  onClose(listener: (info: RpcCloseInfo) => void): () => void {
    const closed = this.#closeInfo
    let listeners = closed ? undefined : (this.#closeListeners ??= new Set())
    let subscribed: typeof listener | undefined = listener
    const notify = (info: RpcCloseInfo) => {
      listeners = undefined
      void Promise.resolve().then(() => {
        const callback = subscribed
        subscribed = undefined
        return callback?.(info)
      }).catch(() => {})
    }
    listeners?.add(notify)
    if (closed) notify(closed)

    return () => {
      subscribed = undefined
      listeners?.delete(notify)
      listeners = undefined
    }
  }

  close(): Promise<void> {
    return this.#modem.close()
  }

  #notifyClose(error: RpcError, reason: RpcCloseReason): void {
    const info = Object.freeze({ error, reason })
    this.#closeInfo = info
    const listeners = this.#closeListeners
    this.#closeListeners = undefined
    if (!listeners) return
    for (const notify of listeners) notify(info)
  }

  #notify(onPeer: (peer: RpcPeer) => void): void {
    const failed = (cause: unknown) => {
      void this.#modem.close(new RpcError('UNAVAILABLE', 'RPC peer callback failed', { cause }))
    }
    try {
      void Promise.resolve(onPeer(this)).catch(failed)
    } catch (cause) {
      failed(cause)
    }
  }
}
