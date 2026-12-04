import { isAnyArrayBuffer, isUint8Array } from 'node:util/types'
import { deadlineAfter, deadlineReached, isTimerDelay } from '@ainess/runtime'
import { observeAbort } from './abort.js'
import { deferred } from './deferred.js'
import type { Deferred } from './deferred.js'
import { byteBody, frame, invalidProtocol, openFrame, readError } from './messages.js'
import type { MessageModem } from './modem.js'
import { IncomingStream, pump } from './stream.js'
import { RpcCallIdsExhaustedError, RpcError, RpcMode } from './types.js'
import type { Bytes, RpcCallFailure, RpcCallOptions } from './types.js'
import { EMPTY, FrameType, MAX_CALL_ID } from './wire.js'
import type { Frame } from './wire.js'

interface Call {
  id: number
  result?: Deferred<Bytes>
  output?: IncomingStream
  upload?: AbortController
  uploadEnded: boolean
  deadlineAt: number
  // Observed calls retain the send time. Other sent calls retain just the flag.
  opened: true | number | undefined
  beforeResponse?: RpcCallOptions['beforeResponse']
  onFailure?: RpcCallOptions['onFailure']
  onResponse?: RpcCallOptions['onResponse']
  responseStarted?: true
  timeout?: NodeJS.Timeout
  abort?: () => void
}

export interface RpcResponseIterator extends AsyncIterableIterator<Bytes> {
  return(): Promise<IteratorResult<Bytes>>
}

function cancelled(signal?: AbortSignal): RpcError {
  return new RpcError('CANCELLED', 'RPC call cancelled', signal && { cause: signal.reason })
}

function timedOut(): RpcError {
  return new RpcError('DEADLINE_EXCEEDED', 'RPC call timed out')
}

function isError<T extends Error>(value: unknown, type: new (...args: never[]) => T): value is T {
  try {
    return value instanceof type
  } catch {
    return false
  }
}

function notifyObserver(observer: () => void): void {
  try {
    const pending = observer()
    if (pending !== undefined) void Promise.resolve(pending).catch(() => {})
  } catch {
    // Observer failures are independent of the RPC call's result.
  }
}

function responseIterator(
  open: (output: IncomingStream) => (() => void) | undefined,
): RpcResponseIterator {
  const output = new IncomingStream()
  let start: typeof open | undefined = open
  return {
    [Symbol.asyncIterator]() { return this },
    next() {
      if (start) {
        const opening = start
        start = undefined
        const cancel = opening(output)
        if (cancel) output.setOnStop(cancel)
      }
      return output.next()
    },
    return() {
      start = undefined
      return output.return()
    },
  }
}

export class OutgoingCalls {
  #calls = new Map<number, Call>()

  constructor(private readonly modem: MessageModem, private readonly defaultTimeoutMs?: number) {}

  request(name: string, dataOrOptions?: Bytes | RpcCallOptions, options?: RpcCallOptions): Promise<Bytes> {
    const result = deferred<Bytes>()
    try {
      this.#start(name, dataOrOptions, options, { result })
    } catch (error) {
      return Promise.reject(error)
    }
    return result.promise
  }

  stream(name: string, dataOrOptions?: Bytes | RpcCallOptions, options?: RpcCallOptions): RpcResponseIterator {
    return responseIterator(output => {
      try {
        const call = this.#start(name, dataOrOptions, options, { output })
        return () => this.#cancel(call, cancelled())
      } catch (error) {
        output.fail(isError(error, Error) ? error : new RpcError('INTERNAL', 'RPC startup failed', { cause: error }))
      }
    })
  }

  closed(error: RpcError): void {
    for (const call of this.#calls.values()) this.#fail(call, error, 'transport')
  }

  #start(name: string, dataOrOptions: Bytes | RpcCallOptions | undefined, options: RpcCallOptions | undefined, target: {
    result?: Deferred<Bytes>
    output?: IncomingStream
  }): Call {
    if (this.modem.failure) throw this.modem.failure
    let data: Bytes = EMPTY
    if (isUint8Array(dataOrOptions)) {
      data = dataOrOptions
    } else if (dataOrOptions !== undefined) {
      if (options !== undefined || dataOrOptions === null || typeof dataOrOptions !== 'object'
        || ArrayBuffer.isView(dataOrOptions) || isAnyArrayBuffer(dataOrOptions)) {
        throw new RpcError('INVALID_ARGUMENT', 'Expected RPC request bytes or call options')
      }
      options = dataOrOptions
    }
    const signal = options?.signal
    if (signal?.aborted) throw cancelled(signal)
    const input = options?.input
    if (input !== undefined && typeof input !== 'function') {
      throw new RpcError('INVALID_ARGUMENT', 'RPC input must be a stream factory')
    }
    const onFailure = options?.onFailure
    if (onFailure !== undefined && typeof onFailure !== 'function') {
      throw new RpcError('INVALID_ARGUMENT', 'RPC failure observer must be a function')
    }
    const onResponse = options?.onResponse
    if (onResponse !== undefined && typeof onResponse !== 'function') {
      throw new RpcError('INVALID_ARGUMENT', 'RPC response observer must be a function')
    }
    const beforeResponse = options?.beforeResponse
    if (beforeResponse !== undefined && typeof beforeResponse !== 'function') {
      throw new RpcError('INVALID_ARGUMENT', 'RPC response check must be a function')
    }
    const timeoutOverride = options?.timeoutMs
    if (timeoutOverride !== undefined && !isTimerDelay(timeoutOverride)) {
      throw new RpcError('INVALID_ARGUMENT', 'Invalid RPC call timeout')
    }
    const timeoutMs = timeoutOverride === undefined ? this.defaultTimeoutMs : timeoutOverride
    const openDeadline = options?.openDeadline
    const openAt = openDeadline?.at
    if (openDeadline !== undefined && (typeof openAt !== 'number' || !Number.isFinite(openAt) || openAt < 0)) {
      throw new RpcError('INVALID_ARGUMENT', 'Invalid RPC OPEN deadline')
    }
    const openCause = openDeadline?.cause
    if (signal?.aborted) throw cancelled(signal)
    if (this.modem.failure) throw this.modem.failure
    const mode = (input ? RpcMode.ClientStream : 0) | (target.output ? RpcMode.ServerStream : 0)
    const open = openFrame(0, name, data, mode)
    let call: Call | undefined
    let aborted = false
    const stopObserving = signal && observeAbort(signal, () => {
      if (call) this.#cancel(call, cancelled(signal))
      else aborted = true
    })
    try {
      if (signal?.aborted || aborted) throw cancelled(signal)
      if (this.modem.failure) throw this.modem.failure
      const id = this.modem.nextCallId
      if (id > MAX_CALL_ID) throw new RpcCallIdsExhaustedError()
      open.id = id
      this.modem.open(id, mode !== RpcMode.Unary)
      call = {
        ...target,
        id,
        upload: input ? new AbortController() : undefined,
        uploadEnded: false,
        deadlineAt: deadlineAfter(timeoutMs),
        opened: undefined,
        beforeResponse,
        onFailure,
        onResponse,
        abort: stopObserving,
      }
      this.#calls.set(id, call)
    } catch (error) {
      stopObserving?.()
      throw error
    }
    const started = call
    const { deadlineAt: timeoutAt } = started
    if (timeoutMs !== undefined) {
      started.timeout = setTimeout(() => this.#cancel(started, timedOut()), timeoutMs).unref()
    }
    const sendBy = Math.min(openAt ?? Infinity, timeoutAt)
    let openExpiry: RpcError | undefined
    const beforeOpen = sendBy === Infinity ? undefined : () => {
      if (deadlineReached(sendBy)) {
        const details = openAt !== undefined && openAt < timeoutAt ? { cause: openCause } : undefined
        openExpiry = new RpcError('DEADLINE_EXCEEDED', 'RPC call timed out before sending OPEN', details)
        return openExpiry
      }
    }
    const expired = beforeOpen?.()
    if (expired) {
      this.#cancel(started, expired)
    } else if (this.modem.trySend(open, this.#calls.size > 1)) {
      started.opened = onFailure ? performance.now() : true
      if (input) void Promise.resolve().then(() => this.#upload(started, input)).catch(error => this.#cancel(started, error))
    } else {
      const queued = this.modem.send(open, () => { started.opened = onFailure ? performance.now() : true }, beforeOpen)
      void (input ? queued.then(() => this.#upload(started, input)) : queued).catch(error => {
        const source = started.opened !== undefined || (openExpiry && error === openExpiry) ? 'local' : 'transport'
        this.#cancel(started, error, source)
      })
    }
    return started
  }

  async #upload(call: Call, input: NonNullable<RpcCallOptions['input']>): Promise<void> {
    const signal = call.upload!.signal
    if (signal.aborted) return
    await pump(input(signal), signal, data => this.modem.sendData(call.id, byteBody(data)))
    if (!signal.aborted) this.#endInput(call)
  }

  #endInput(call: Call): void {
    if (call.uploadEnded) return
    call.uploadEnded = true
    void this.modem.send(frame(FrameType.EndInput, call.id)).catch(error => this.#cancel(call, error, 'transport'))
  }

  receive(value: Frame, release: () => void): void {
    const { id, type, body } = value
    if (type !== FrameType.StopInput && type !== FrameType.Data && type !== FrameType.End && type !== FrameType.Error) {
      invalidProtocol('Unexpected frame for an outgoing RPC call')
    }

    const call = this.#calls.get(id)
    if (!call) {
      if (id > this.modem.lastOpened(id)) invalidProtocol('Response for an unopened RPC call')
      release()
      return
    }
    if (call.opened === undefined) invalidProtocol('Response for an unsent RPC call')
    if (type === FrameType.StopInput) {
      if (!call.upload) invalidProtocol('STOP_INPUT for a call without an upload')
      if (call.uploadEnded) return
      call.upload.abort()
      this.modem.dropData(id, cancelled())
      this.#endInput(call)
      return
    }
    if (type === FrameType.Error) {
      this.#fail(call, readError(body), 'remote')
      return
    }
    const { output, beforeResponse } = call
    if (type === FrameType.Data && !output) invalidProtocol('Streaming response for a unary result')
    if (type === FrameType.End && output && body.length !== 0) invalidProtocol('Streaming END contains a response body')
    if ((beforeResponse || call.deadlineAt !== Infinity) && !this.#acceptResponse(call, release)) return
    if (type === FrameType.Data) {
      if (call.onFailure) call.responseStarted = true
      output!.push(body, release)
      if (call.onResponse) this.#notifyResponse(call, call.onResponse)
      return
    }
    release()
    this.#retire(call)
    output?.end()
    call.result?.resolve(body === EMPTY ? Buffer.alloc(0) : body)
    call.abort?.()
    if (call.onResponse) this.#notifyResponse(call, call.onResponse)
    if (!call.uploadEnded) call.upload?.abort()
  }

  #acceptResponse(call: Call, release: () => void): boolean {
    if (deadlineReached(call.deadlineAt)) {
      this.#cancel(call, timedOut())
    } else if (call.beforeResponse) {
      try {
        const check = call.beforeResponse
        const pending = check()
        if (pending !== undefined) void Promise.resolve(pending).catch(() => {})
        if (deadlineReached(call.deadlineAt)) this.#cancel(call, timedOut())
      } catch (cause) {
        const error = isError(cause, RpcError) ? cause : new RpcError('INTERNAL', 'RPC response check failed', { cause })
        this.#fail(call, error, 'local', true)
      }
    }
    // The check can synchronously retire this call via cancellation or closing its peer.
    if (this.#calls.has(call.id)) return true
    release()
    return false
  }

  #notifyResponse(call: Call, onResponse: () => void): void {
    call.onResponse = undefined
    notifyObserver(onResponse)
  }

  #cancel(call: Call, error: unknown, source: 'local' | 'transport' = 'local'): void {
    const failure = isError(error, RpcError) ? error : new RpcError('INTERNAL', 'RPC input failed', { cause: error })
    this.#fail(call, failure, source, true)
  }

  #fail(call: Call, error: RpcError, source: RpcCallFailure['source'], notifyPeer = false): void {
    if (!this.#retire(call, error)) return
    call.onResponse = undefined
    // An upload abort listener can immediately open another call.
    if (notifyPeer && call.opened !== undefined && !this.modem.failure) {
      void this.modem.send(frame(FrameType.Cancel, call.id)).catch(() => {})
    }
    call.output?.fail(error, source !== 'remote')
    call.result?.reject(error)
    call.abort?.()
    const { onFailure, opened } = call
    if (onFailure) {
      notifyObserver(() => onFailure({
        error,
        source,
        sentAt: typeof opened === 'number' ? opened : undefined,
        responseStarted: call.responseStarted,
      }))
    }
    if (!call.uploadEnded) call.upload?.abort()
  }

  #retire(call: Call, error?: RpcError): boolean {
    if (!this.#calls.delete(call.id)) return false
    clearTimeout(call.timeout)
    if (error || call.upload || call.output) this.modem.retire(call.id, error)
    return true
  }
}
