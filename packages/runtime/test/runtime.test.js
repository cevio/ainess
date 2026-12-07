import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { backoffDelay } from '../dist/index.js'
import { captureFiberScope, waitForFiberActivation } from '../dist/cordis.js'

test('normalizes dense Cordis injection lists without sharing the caller array', async () => {
  const { normalizeInject } = await import('@ainess/runtime/cordis')
  const inject = ['models', 'db', 'models']
  const result = normalizeInject(inject, 'test inject')
  inject[0] = 'changed'
  assert.deepEqual(result, ['models', 'db', 'models'])
  assert.deepEqual(normalizeInject(undefined, 'test inject'), [])
  for (const invalid of [null, 'db', ['', 'db'], new Array(1), [null]]) {
    assert.throws(() => Reflect.apply(normalizeInject, undefined, [invalid, 'test inject']), {
      name: 'TypeError', message: /test inject must be an array of non-empty service names/,
    })
  }
})

test('detects the Standard Schema validation capability without checking its metadata', async () => {
  const { hasStandardSchemaValidator } = await import('@ainess/runtime')
  const validate = () => ({ value: 'parsed' })
  const callable = Object.assign(() => {}, { '~standard': { validate } })
  assert.equal(hasStandardSchemaValidator(callable), true)
  assert.equal(hasStandardSchemaValidator({ '~standard': { version: 2, validate } }), true)
  for (const value of [null, undefined, 1, {}, { '~standard': { validate: 'validation' } }]) {
    assert.equal(hasStandardSchemaValidator(value), false)
  }
})

test('captures the checked Standard Schema validator with its original receiver', async () => {
  const { captureStandardSchemaValidator } = await import('@ainess/runtime')
  let schemaReads = 0
  let validatorReads = 0
  const props = {
    get validate() {
      validatorReads++
      const validate = /** @this {object} @param {unknown} value */ function (value) {
        assert.equal(this, props)
        return { value }
      }
      return Object.setPrototypeOf(validate, null)
    },
  }
  const validate = captureStandardSchemaValidator({
    get '~standard'() {
      schemaReads++
      return props
    },
  })
  assert.ok(validate)
  assert.deepEqual(validate(42), { value: 42 })
  assert.deepEqual(validate('again'), { value: 'again' })
  assert.equal(schemaReads, 1)
  assert.equal(validatorReads, 1)
  assert.equal(captureStandardSchemaValidator({ '~standard': { validate: false } }), undefined)
})

test('timer delays share the platform upper bound and the caller minimum', async () => {
  const { isTimerDelay, maximumTimerDelay } = await import('@ainess/runtime')
  assert.equal(maximumTimerDelay, 2_147_483_647)
  for (const value of [0, -1, 0.5, NaN, Infinity, '1', maximumTimerDelay + 1]) {
    assert.equal(isTimerDelay(value), false)
  }
  assert.equal(isTimerDelay(0, 0), true)
  assert.equal(isTimerDelay(1), true)
  assert.equal(isTimerDelay(maximumTimerDelay), true)
  assert.equal(isTimerDelay(2, 3), false)
})

test('monotonic deadlines expire at their boundary and can be unbounded', async (t) => {
  const { deadlineAfter, deadlineReached } = await import('@ainess/runtime')
  let now = 100.5
  t.mock.method(performance, 'now', () => now)
  const deadline = deadlineAfter(20)
  assert.equal(deadline, 120.5)
  now = 120.49
  assert.equal(deadlineReached(deadline), false)
  now = 120.5
  assert.equal(deadlineReached(deadline), true)
  assert.equal(deadlineAfter(), Infinity)
  assert.equal(deadlineReached(Infinity), false)
})

test('TCP binding comparison can pin the actual address and port selected at startup', async () => {
  const { matchesTcpBinding } = await import('@ainess/runtime')
  const bound = { address: '127.0.0.1', port: 42_000 }
  const previous = { host: 'localhost', port: 0 }
  assert.equal(matchesTcpBinding(bound, previous, { host: bound.address, port: bound.port }), true)
  assert.equal(matchesTcpBinding(bound, previous, previous), true)
  assert.equal(matchesTcpBinding(bound, previous, { host: '0.0.0.0', port: bound.port }), false)
  assert.equal(matchesTcpBinding(bound, previous, { ...previous, port: 42_001 }), false)
})

test('temporary startup cancellation is isolated from a successfully started resource', async () => {
  const { waitForSignal, withStartupSignal } = await import('@ainess/runtime/abort')
  const controller = new AbortController()
  const resource = await withStartupSignal(controller.signal, signal => Promise.resolve(signal))
  controller.abort()
  assert.equal(resource.aborted, false)
  await assert.rejects(withStartupSignal(controller.signal, () => {
    assert.fail('Should not start with an already cancelled signal')
  }), error => error === controller.signal.reason)

  const pending = new AbortController()
  const waiting = withStartupSignal(pending.signal, signal => waitForSignal(new Promise(() => {}), signal))
  const reason = new Error('startup interrupted')
  pending.abort(reason)
  await assert.rejects(waiting, reason)
})

for (const entry of ['@ainess/runtime', '@ainess/runtime/abort']) {
  test(`${entry} stops waiting on abort and observes the task's late rejection`, async () => {
    /** @type {typeof import('@ainess/runtime')} */
    const { waitForSignal } = await import(entry)
    const controller = new AbortController()
    const error = new Error('wait cancelled')
    /** @type {(error: Error) => void} */
    let rejectTask = () => {}
    const task = new Promise((_resolve, reject) => { rejectTask = reject })
    const waiting = waitForSignal(task, controller.signal)
    controller.abort(error)
    await assert.rejects(waiting, error)
    rejectTask(new Error('task finished later'))
    await assert.rejects(waitForSignal(Promise.reject(new Error('already started')), controller.signal), error)
    assert.equal(await waitForSignal(Promise.resolve(42), new AbortController().signal), 42)
    await assert.rejects(waitForSignal(Promise.reject(error)), error)
  })
}

for (const entry of ['@ainess/runtime', '@ainess/runtime/abort']) {
  test(`${entry} observes cancellation even after another listener stops propagation`, async () => {
    /** @type {typeof import('@ainess/runtime')} */
    const { waitForSignal } = await import(entry)
    const controller = new AbortController()
    controller.signal.addEventListener('abort', event => event.stopImmediatePropagation())
    let finish = () => {}
    const task = new Promise((resolve) => { finish = () => resolve('complete') })
    const waiting = waitForSignal(task, controller.signal)
    const error = new Error('wait cancelled')
    controller.abort(error)
    finish()
    await assert.rejects(waiting, error)
  })
}

test('the browser entry waits and cancels with its original reason without AbortSignal.any', async t => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
  assert.ok(any)
  Object.defineProperty(AbortSignal, 'any', { value: undefined })
  t.after(() => Object.defineProperty(AbortSignal, 'any', any))
  const { waitForSignal } = await import('@ainess/runtime')
  const controller = new AbortController()
  assert.equal(await waitForSignal(Promise.resolve('ready'), controller.signal), 'ready')

  const reason = new Error('cancelled without AbortSignal.any')
  const task = new Promise(() => {})
  const waiting = waitForSignal(task, controller.signal)
  controller.abort(reason)
  await assert.rejects(waiting, cause => cause === reason)
})

test('browser abort scopes release old-engine observers on disposal and cancellation', async t => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
  assert.ok(any)
  Object.defineProperty(AbortSignal, 'any', { value: undefined })
  t.after(() => Object.defineProperty(AbortSignal, 'any', any))
  const { createAbortScope, observeAbort } = await import('@ainess/runtime')
  const one = new AbortController()
  const two = new AbortController()
  const disposed = createAbortScope([one.signal, two.signal])
  const active = createAbortScope([one.signal, two.signal])
  disposed.dispose()
  const notify = t.mock.fn()
  const stop = observeAbort(two.signal, notify)
  observeAbort(two.signal, notify)
  stop()

  const firstReason = new Error('second source cancelled first')
  two.abort(firstReason)
  assert.equal(disposed.signal.aborted, false)
  assert.equal(active.signal.reason, firstReason)
  assert.equal(notify.mock.callCount(), 1)
  const nextReason = new Error('first source cancelled second')
  one.abort(nextReason)
  assert.equal(active.signal.reason, firstReason)
  assert.equal(createAbortScope([one.signal, two.signal]).signal.reason, nextReason)
})

test('old-engine abort scopes keep the first reason when its observer synchronously aborts another source', async t => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
  assert.ok(any)
  Object.defineProperty(AbortSignal, 'any', { value: undefined })
  t.after(() => Object.defineProperty(AbortSignal, 'any', any))
  const { createAbortScope, observeAbort } = await import('@ainess/runtime')
  const first = new AbortController()
  const second = new AbortController()
  const third = new AbortController()
  const reason = new Error('the first source')
  observeAbort(first.signal, () => second.abort(new Error('the second source')))
  const intermediate = createAbortScope([second.signal])
  intermediate.signal.addEventListener('abort', () => third.abort(new Error('the third source')))
  const combined = createAbortScope([third.signal, second.signal, first.signal])
  const unrelated = createAbortScope([third.signal, second.signal])

  first.abort(reason)

  assert.equal(combined.signal.reason, reason)
  assert.equal(unrelated.signal.reason, second.signal.reason)
})

test('backoff doubles to its cap with half-to-full jitter and the caller rounding rule', () => {
  assert.equal(backoffDelay(100, 250, 0, Math.round, 0), 50)
  assert.equal(backoffDelay(100, 250, 1, Math.round, 0.5), 150)
  assert.equal(backoffDelay(100, 250, 20, Math.round, 0.5), 188)
  assert.equal(backoffDelay(100, 250, 20, Math.floor, 0.5), 187)
  assert.equal(backoffDelay(1, 1, 0, Math.floor, 0), 1)
  assert.equal(backoffDelay(1, 2 ** 35, 35, Math.floor, 0.5), 3 * 2 ** 33)
  assert.equal(backoffDelay(1, 250, 100_000, Math.floor, 0.5), 187)
})

test('identifies the signal reason and Node cancellation tied to that reason', async () => {
  const { isAbortFromSignal } = await import('@ainess/runtime/abort')
  const runtime = await import('@ainess/runtime')
  assert.equal(Reflect.get(runtime, 'isAbortFromSignal'), isAbortFromSignal)
  const controller = new AbortController()
  const reason = new Error('stop listening')
  const waiting = once(new EventEmitter(), 'listening', { signal: controller.signal }).catch(error => error)
  assert.equal(isAbortFromSignal(reason, controller.signal), false)
  controller.abort(reason)
  const error = await waiting
  assert.equal(error.code, 'ABORT_ERR')
  assert.equal(isAbortFromSignal(reason, controller.signal), true)
  assert.equal(isAbortFromSignal(error, controller.signal), true)
  assert.equal(isAbortFromSignal(error, AbortSignal.abort(new Error('different operation'))), false)
  assert.equal(isAbortFromSignal(new Error('independent failure', { cause: reason }), controller.signal), false)
  assert.equal(isAbortFromSignal(error), false)
})

test('activation waits for injected services and a scope records disposal', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  let activated = false
  const waiting = app.plugin({
    inject: ['runtime.test'],
    apply() { activated = true },
  })
  const scope = captureFiberScope(waiting.ctx)
  assert.equal(scope.owns(app.fiber), true)
  assert.equal(scope.isCurrent(), true)
  const active = waitForFiberActivation(app, waiting)
  await waiting.await()
  assert.equal(activated, false)
  await app.plugin(ctx => { ctx.provide('runtime.test', true) }).await()
  await active
  assert.equal(activated, true)
  await waiting.dispose()
  assert.equal(scope.isCurrent(), false)
})
