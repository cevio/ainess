import { addAbortListener } from 'node:events'
import { get, type IncomingMessage } from 'node:http'
import { get as getSecure } from 'node:https'
import type { Duplex } from 'node:stream'
import { waitForSignal } from '@ainess/runtime/abort'
import type { Context, Disposable } from '@deepseek-ai/cordis'
import { refuseUpgrade, type Peer } from './connection.js'
import type { WebSocketTransportOptions } from './options.js'
import { clientHandshake, errorHeaders, switchingProtocols, upstreamRequest } from './proxy-handshake.js'
import type { Upgrade, WebSocketProxyMatch, WebSocketProxyOptions } from './types.js'

export function ownProxy(ctx: Context, install: () => Disposable<Promise<void>>): Disposable<Promise<void>> {
  // Cordis runs the effect cleanup once. A concurrent explicit removal must also await it.
  let closing: Promise<void> | undefined
  const dispose = ctx.effect(() => {
    const remove = install()
    return () => closing = remove()
  }, 'websocket.proxy()')
  return async () => {
    // An abort listener can call back into this disposer before remove() returns.
    await dispose()
    return closing
  }
}

export function selectProxy<T extends WebSocketProxyOptions>(rules: Set<T>, input: WebSocketProxyMatch) {
  for (const rule of [...rules]) {
    if (!rules.has(rule)) continue
    const matches = rule.match(input)
    if (typeof matches !== 'boolean') {
      void Promise.resolve(matches).catch(() => {})
      throw new TypeError('WebSocket proxy match must return a boolean synchronously')
    }
    if (matches) return rule
  }
}

export function openProxy(
  upgrade: Upgrade,
  input: WebSocketProxyMatch,
  rule: WebSocketProxyOptions,
  options: WebSocketTransportOptions,
  reportError: (error: unknown) => void,
): Peer {
  const { socket } = upgrade
  const early = [upgrade.head]
  let buffered = upgrade.head.length
  const lifetime = new AbortController()
  const { signal } = lifetime
  const deadline = performance.now() + options.handshakeTimeoutMs
  const timer = setTimeout(() => reject(504), options.handshakeTimeoutMs).unref()
  const shutdown = upgrade.signal && addAbortListener(upgrade.signal, close)
  let upstream: Duplex | undefined
  let upstreamClosed: Promise<void> | undefined
  let drainTimer: NodeJS.Timeout | undefined

  function cancel() {
    clearTimeout(timer)
    lifetime.abort()
  }

  function reject(status: number, headers?: string[]) {
    if (signal.aborted || upstream) return
    const expired = performance.now() >= deadline
    cancel()
    if (expired) refuseUpgrade(socket, 504)
    else refuseUpgrade(socket, status, headers)
  }

  function canContinue() {
    if (signal.aborted || socket.destroyed) return false
    if (performance.now() < deadline) return true
    reject(504)
    return false
  }

  function terminate() {
    cancel()
    upstream?.destroy()
    socket.destroy()
  }

  function close() {
    if (upstream) terminate()
    else reject(503)
  }

  function end() {
    if (!upstream) return terminate()
    if (drainTimer) return
    // Flush bytes already forwarded (including a peer's Close frame) even on a half-close.
    drainTimer = setTimeout(terminate, options.closeTimeoutMs).unref()
    lifetime.abort()
    socket.end(() => socket.destroy())
    upstream.end(() => upstream?.destroy())
  }

  // Pausing immediately can hide a FIN behind unread data. Read at most one stream
  // high-water mark (plus the last chunk) while the upstream handshake is pending.
  function hold(chunk: Buffer) {
    early.push(chunk)
    buffered += chunk.length
    if (buffered >= socket.readableHighWaterMark) socket.pause()
  }

  socket.on('data', hold)
  socket.once('error', terminate)
  socket.once('end', end)
  const closed = new Promise<void>(finish => socket.once('close', () => {
    shutdown?.[Symbol.dispose]()
    socket.off('data', hold)
    socket.off('end', end)
    socket.off('error', terminate)
    if (!drainTimer) terminate()
    finish(upstreamClosed)
  })).then(() => clearTimeout(drainTimer))

  async function start() {
    if (signal.aborted) return
    const handshake = clientHandshake(input)
    if (!handshake) return reject(400)
    if (!canContinue()) return
    const decision = await waitForSignal(Promise.resolve(rule.resolve({ ...input, signal })), signal)
    if (!canContinue()) return
    const request = upstreamRequest(input, handshake, decision)
    if (typeof request === 'number') return reject(request)
    if (!canContinue()) return

    const { protocol, ...destination } = request
    const dial = protocol === 'wss:' ? getSecure : get
    const outgoing = dial({ ...destination, agent: false, rejectUnauthorized: true, signal })
    const failed = () => reject(502)
    const refused = (response: IncomingMessage) => {
      const code = response.statusCode ?? 502
      response.destroy()
      if (code >= 400 && code <= 599) reject(code, errorHeaders(response))
      else reject(502)
    }
    const upgraded = (response: IncomingMessage, peer: Duplex, first: Buffer) => {
      upstreamClosed = new Promise(finish => peer.once('close', () => {
        peer.off('error', terminate)
        peer.off('end', end)
        if (upstream && !drainTimer) terminate()
        finish()
      }))
      peer.once('error', terminate)
      if (signal.aborted || socket.destroyed) return peer.destroy()
      const reply = switchingProtocols(response, handshake)
      if (!reply || performance.now() >= deadline) {
        peer.destroy()
        return reject(reply ? 504 : 502)
      }
      clearTimeout(timer)
      upstream = peer
      peer.once('end', end)
      socket.pause()
      socket.off('data', hold)
      socket.write(reply)
      // Put each parser's read-ahead first in its stream, under the same backpressure as later bytes.
      if (first.length) peer.unshift(first)
      if (buffered) socket.unshift(early.length === 1 ? early[0] : Buffer.concat(early, buffered))
      early.length = 0
      socket.pipe(peer, { end: false })
      peer.pipe(socket, { end: false })
    }
    outgoing.once('error', failed)
    outgoing.once('response', refused)
    outgoing.once('upgrade', upgraded)
    upstreamClosed = new Promise(finish => outgoing.once('close', () => {
      outgoing.off('error', failed)
      outgoing.off('response', refused)
      outgoing.off('upgrade', upgraded)
      finish()
    }))
  }

  // Track the peer in the rule and ingress before calling reentrant host code.
  void Promise.resolve().then(start).catch(() => {
    if (signal.aborted) return
    reject(500)
    reportError(new Error('WebSocket proxy resolve failed or returned an invalid decision'))
  })
  return { closed, close, terminate }
}
