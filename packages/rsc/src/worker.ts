import { addAbortListener, once } from 'node:events'
import { ReadableStream, type ReadableStreamDefaultController, type ReadableStreamDefaultReader } from 'node:stream/web'
import { MessageChannel, type MessagePort, parentPort, Worker } from 'node:worker_threads'
import { isTimerDelay } from '@ainess/runtime'
import { assertVerifiedRscArtifact, type VerifiedRscArtifact } from './artifact.js'
import { isRscFunctionError, RscFunctionError, type RscFunctionInvoker, type RscFunctionRequest } from './functions.js'
import {
  isRscRenderError, RscRenderError, type RscRenderer, type RscRenderRequest, type RscRenderStream,
} from './renderer.js'

export interface RscWorkerOptions {
  readonly workerData?: unknown
  readonly execArgv?: readonly string[]
  readonly signal?: AbortSignal
  readonly shutdownTimeoutMs?: number
}

export interface RscWorker<Input = unknown, RequestContext = unknown> extends RscRenderer<Input, RequestContext> {
  readonly functions?: RscFunctionInvoker<RequestContext>
  close(): Promise<void>
}

export interface RscWorkerServiceOptions<RequestContext = unknown> {
  readonly functions?: RscFunctionInvoker<RequestContext>
  readonly dispose?: () => void | Promise<void>
}

type Failure = {
  name: string
  message: string
  code?: RscRenderError['code']
  functionCode?: RscFunctionError['code']
}
type WorkerFunctionRequest = Omit<RscFunctionRequest, 'signal' | 'body'> & { body: ReadableStream<Uint8Array> }
type Operation = { kind: 'render'; request: Omit<RscRenderRequest, 'signal'> }
  | { kind: 'invoke'; request: WorkerFunctionRequest }
type OwnerMessage = (Operation & { port: MessagePort }) | { kind: 'shutdown' }
type Reply = { kind: 'flight'; source: ReadableStream<Uint8Array> }
  | { kind: 'done'; failure?: Failure; readFailure?: Failure }
type ControlReply = { kind: 'ready'; functions?: boolean } | { kind: 'stopped'; failure?: Failure }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse })
  return { promise, resolve, reject }
}

function describeDispatchFailure(value: unknown): Failure | undefined {
  if (isRscRenderError(value)) return { name: value.name, message: value.message, code: value.code }
  if (isRscFunctionError(value)) return { name: value.name, message: value.message, functionCode: value.code }
}

function describeFailure(value: unknown): Failure {
  const dispatchFailure = describeDispatchFailure(value)
  if (dispatchFailure) return dispatchFailure
  if (value instanceof Error) return { name: value.name, message: value.message }
  return { name: 'Error', message: 'RSC worker failed' }
}

function restoreFailure({ name, message, code, functionCode }: Failure): Error {
  if (code) return new RscRenderError(code, message)
  if (functionCode) return new RscFunctionError(functionCode, message)
  const error = new Error(message)
  error.name = name
  return error
}

async function waitControl(worker: Worker, signal: AbortSignal): Promise<ControlReply> {
  try {
    const [message] = await once(worker, 'message', { signal }) as [ControlReply]
    return message
  } catch (error) {
    signal.throwIfAborted()
    throw error
  }
}

/** Runs an already verified immutable publication in a local React Server Component Worker. */
export async function startRscArtifactWorker<Input = unknown, RequestContext = unknown>(
  artifact: VerifiedRscArtifact, options?: Omit<RscWorkerOptions, 'workerData'>,
): Promise<RscWorker<Input, RequestContext>> {
  assertVerifiedRscArtifact(artifact)
  return startRscWorker(new URL('./artifact-worker.js', import.meta.url), { ...options, workerData: artifact })
}

/** Starts an RSC runtime in a separate React module environment inside the current deployment. */
export async function startRscWorker<Input = unknown, RequestContext = unknown>(
  entry: string | URL, options: RscWorkerOptions = {},
): Promise<RscWorker<Input, RequestContext>> {
  const { signal, execArgv = ['--conditions=react-server'], workerData, shutdownTimeoutMs = 5_000 } = options
  if (!isTimerDelay(shutdownTimeoutMs, 0)) {
    throw new RangeError('Invalid RSC worker shutdown timeout')
  }
  signal?.throwIfAborted()
  const worker = new Worker(entry, { execArgv: [...execArgv], workerData })
  const lifetime = new AbortController()
  const exited = new Promise<void>((resolve) => worker.once('exit', (code) => {
    lifetime.abort(new Error(`RSC worker exited with code ${code}`))
    resolve()
  }))
  worker.on('error', (error) => lifetime.abort(error))
  const startup = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  let hasFunctions: boolean | undefined
  try {
    const ready = await waitControl(worker, startup)
    if (ready.kind !== 'ready') throw new Error('RSC worker did not signal readiness')
    hasFunctions = ready.functions
    startup.throwIfAborted()
  } catch (error) {
    await worker.terminate()
    throw error
  }

  let closing: Promise<void> | undefined
  function checkAvailable() {
    if (closing) throw new Error('RSC worker is closed')
    lifetime.signal.throwIfAborted()
  }
  const functions: RscFunctionInvoker<RequestContext> | undefined = hasFunctions ? {
    async invoke({ signal, body, target, context, contentType }) {
      checkAvailable()
      signal?.throwIfAborted()
      const upload = createUpload(body)
      const request = { target, context, contentType, body: upload.source }
      return await callInWorker(worker, lifetime.signal, { kind: 'invoke', request }, signal, upload)
    },
  } : undefined
  return {
    functions,
    async render({ signal, target, input, context, identifierPrefix }) {
      checkAvailable()
      const request = { target, input, context, ...(identifierPrefix !== undefined && { identifierPrefix }) }
      const operation = { kind: 'render', request } as const
      return await callInWorker(worker, lifetime.signal, operation, signal)
    },
    close() {
      return closing ??= (async () => {
        if (lifetime.signal.aborted) {
          await exited
          lifetime.signal.throwIfAborted()
        }
        const shutdown = AbortSignal.any([lifetime.signal, AbortSignal.timeout(shutdownTimeoutMs)])
        worker.postMessage({ kind: 'shutdown' } satisfies OwnerMessage)
        try {
          const result = await waitControl(worker, shutdown)
          if (result.kind !== 'stopped') throw new Error('RSC worker did not acknowledge shutdown')
          if (result.failure) throw restoreFailure(result.failure)
        } finally {
          await worker.terminate()
        }
      })()
    },
  }
}

function createUpload(body: AsyncIterable<Uint8Array>) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let iterator: AsyncIterator<Uint8Array> | undefined
  let finished = false

  function stop(reason?: unknown) {
    if (finished) return
    finished = true
    controller.error(reason)
    try {
      // An unresponsive caller-owned producer must not delay worker cleanup.
      void Promise.resolve(iterator?.return?.()).catch(() => {})
    } catch {
      // A producer may also throw synchronously while being returned.
    }
  }

  const source = new ReadableStream<Uint8Array>({
    start(value) { controller = value },
    async pull() {
      try {
        const item = await (iterator ??= body[Symbol.asyncIterator]()).next()
        if (finished) return
        if (item.done) {
          finished = true
          controller.close()
        } else {
          controller.enqueue(item.value)
        }
      } catch (error) {
        stop(error)
      }
    },
    cancel: stop,
  }, { highWaterMark: 0 })
  return { source, stop }
}

async function callInWorker(
  worker: Worker, lifetime: AbortSignal, operation: Operation, signal?: AbortSignal,
  upload?: ReturnType<typeof createUpload>,
): Promise<RscRenderStream> {
  signal?.throwIfAborted()
  const { port1: port, port2: remote } = new MessageChannel()
  const ready = deferred<ReadableStream<Uint8Array>>()
  const ended = deferred<unknown>()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let source: ReadableStream<Uint8Array> | undefined
  let finished = false
  let readFailure: Error | undefined

  function cancel() {
    if (finished) return
    port.postMessage('cancel')
    upload?.stop(signal?.reason)
    const stopped = reader ? reader.cancel() : source?.cancel()
    void stopped?.catch(() => {})
  }

  function finish(error?: unknown) {
    if (finished) return
    finished = true
    upload?.stop(error)
    workerAbort[Symbol.dispose]()
    callerAbort?.[Symbol.dispose]()
    if (!source) ready.reject(error ?? new Error('RSC worker closed before starting Flight'))
    ended.resolve(error)
    port.close()
  }

  function lostWorker() {
    cancel()
    finish(lifetime.reason)
  }

  function callerAborted() {
    ready.reject(signal?.reason)
    cancel()
  }

  const workerAbort = addAbortListener(lifetime, lostWorker)
  const callerAbort = signal && addAbortListener(signal, callerAborted)
  port.on('message', (reply: Reply) => {
    if (reply.kind === 'done') {
      if (reply.readFailure) readFailure = restoreFailure(reply.readFailure)
      finish(reply.failure && restoreFailure(reply.failure))
    } else {
      source = reply.source
      ready.resolve(source)
      if (signal?.aborted) cancel()
    }
  })
  port.once('close', () => {
    if (finished) return
    cancel()
    finish(new Error('RSC worker closed the Flight channel'))
  })
  try {
    worker.postMessage({ ...operation, port: remote } satisfies OwnerMessage,
      upload ? [remote, upload.source] : [remote])
  } catch (error) {
    remote.close()
    finish(error)
  }
  const flight = await ready.promise
  let taken = false
  let closing: Promise<void> | undefined
  function close() {
    return closing ??= (async () => {
      cancel()
      const failure = await ended.promise
      if (failure !== undefined) throw failure
    })()
  }

  async function* read() {
    const current = flight.getReader()
    reader = current
    let failed = false
    try {
      if (!finished && operation.kind === 'invoke') {
        signal?.throwIfAborted()
        port.postMessage('read')
      }
      for (;;) {
        signal?.throwIfAborted()
        lifetime.throwIfAborted()
        const item = await current.read()
        signal?.throwIfAborted()
        lifetime.throwIfAborted()
        if (item.done) break
        yield item.value
      }
    } catch (error) {
      failed = true
      throw error
    } finally {
      current.releaseLock()
      reader = undefined
      try {
        await close()
      } catch (error) {
        // The cleanup acknowledgment can also carry a typed read failure.
        if (!failed && !readFailure) throw error
      }
    }
    if (readFailure) throw readFailure
  }

  return {
    close,
    flight: {
      [Symbol.asyncIterator]() {
        if (taken) throw new TypeError('RSC Flight stream has already been consumed')
        taken = true
        const iterator = read()
        return {
          next: () => iterator.next(),
          async return() {
            // Close before waiting for the generator, whose pending read may be waiting for cancellation.
            const [, result] = await Promise.all([close(), iterator.return(undefined)])
            return result
          },
        }
      },
    },
  }
}

/** Announces worker readiness after the worker has created its renderer and its application resources. */
export function serveRscWorker<Input, RequestContext>(
  renderer: RscRenderer<Input, RequestContext>, options: RscWorkerServiceOptions<RequestContext> = {},
): void {
  const parent = parentPort
  if (!parent) throw new Error('RSC worker service requires a worker thread')
  const shutdown = new AbortController()
  const active = new Set<Promise<void>>()

  const stop = async () => {
    shutdown.abort()
    let failure: Failure | undefined
    try {
      await Promise.all(active)
      await options.dispose?.()
    } catch (error) {
      failure = describeFailure(error)
    } finally {
      parent.postMessage({ kind: 'stopped', failure } satisfies ControlReply)
      parent.close()
    }
  }

  parent.on('message', (message: OwnerMessage) => {
    if (message.kind === 'shutdown') {
      void stop()
      return
    }
    const flight = serveFlight(message.port, shutdown.signal, message.kind, async signal => {
      if (message.kind === 'render') {
        const request = message.request as Omit<RscRenderRequest<Input, RequestContext>, 'signal'>
        return renderer.render({ ...request, signal })
      }
      if (!options.functions) throw new RscFunctionError('FUNCTION_NOT_FOUND', 'Worker has no RSC server functions')
      const request = message.request as Omit<RscFunctionRequest<RequestContext>, 'signal'>
      return options.functions.invoke({ ...request, signal })
    })
    active.add(flight)
    void flight.then(() => active.delete(flight))
  })
  parent.postMessage({ kind: 'ready', functions: options.functions !== undefined } satisfies ControlReply)
}

async function serveFlight(
  port: MessagePort,
  shutdown: AbortSignal,
  kind: Operation['kind'],
  produce: (signal: AbortSignal) => Promise<RscRenderStream>,
): Promise<void> {
  const cancellation = new AbortController()
  const signal = AbortSignal.any([cancellation.signal, shutdown])
  const completion = deferred<void>()
  let demand = kind === 'invoke' ? deferred<void>() : undefined
  let output: ReadableStreamDefaultController<Uint8Array> | undefined
  let render: RscRenderStream | undefined
  let failure: Failure | undefined
  let readFailure: Failure | undefined
  let completed = false
  function complete() {
    completed = true
    completion.resolve()
  }
  function onAbort() {
    if (completed) return
    demand?.resolve()
    output?.error(signal.reason)
    complete()
  }
  const cancel = () => cancellation.abort()
  port.on('message', (message: 'read' | 'cancel') => {
    if (message === 'cancel') return cancel()
    demand?.resolve()
    demand = undefined
  })
  port.once('close', cancel)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    signal.throwIfAborted()
    render = await produce(signal)
    signal.throwIfAborted()
    const flight = render.flight
    let iterator = kind === 'render' ? flight[Symbol.asyncIterator]() : undefined
    const source = new ReadableStream<Uint8Array>({
      start(controller) { output = controller },
      async pull(controller) {
        try {
          // Transferring a Web Stream prefetches independently of its remote reader.
          if (demand) await demand.promise
          if (completed) return
          iterator ??= flight[Symbol.asyncIterator]()
          const item = await iterator.next()
          if (completed) return
          if (item.done) {
            controller.close()
            complete()
          } else {
            controller.enqueue(item.value)
          }
        } catch (error) {
          if (completed) return
          const dispatchFailure = describeDispatchFailure(error)
          if (dispatchFailure) {
            // Structured cloning loses application error types. Report after any preceding bytes.
            readFailure = dispatchFailure
            controller.close()
          } else {
            controller.error(error)
          }
          complete()
        }
      },
      cancel() { output = undefined; cancel() },
    }, { highWaterMark: 0 })
    // The native stream carries bytes and pull requests. The port acknowledges renderer cleanup.
    port.postMessage({ kind: 'flight', source } satisfies Reply, [source])
    await completion.promise
  } catch (error) {
    if (!signal.aborted) failure = describeFailure(error)
  } finally {
    signal.removeEventListener('abort', onAbort)
    try {
      await render?.close()
    } catch (error) {
      failure = describeFailure(error)
    }
    port.postMessage({ kind: 'done', failure, readFailure } satisfies Reply)
    port.close()
  }
}
