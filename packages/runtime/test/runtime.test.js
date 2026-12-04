import assert from 'node:assert/strict'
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

test('the Node abort entry observes cancellation even after another listener stops propagation', async () => {
  const { waitForSignal } = await import('@ainess/runtime/abort')
  const controller = new AbortController()
  controller.signal.addEventListener('abort', event => event.stopImmediatePropagation())
  let finish = () => {}
  const task = new Promise((resolve) => { finish = () => resolve('complete') })
  const waiting = waitForSignal(task, controller.signal)
  const error = new Error('Node wait cancelled')
  controller.abort(error)
  finish()
  await assert.rejects(waiting, error)
})

test('backoff doubles to its cap with half-to-full jitter and the caller rounding rule', () => {
  assert.equal(backoffDelay(100, 250, 0, Math.round, 0), 50)
  assert.equal(backoffDelay(100, 250, 1, Math.round, 0.5), 150)
  assert.equal(backoffDelay(100, 250, 20, Math.round, 0.5), 188)
  assert.equal(backoffDelay(100, 250, 20, Math.floor, 0.5), 187)
  assert.equal(backoffDelay(1, 1, 0, Math.floor, 0), 1)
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
