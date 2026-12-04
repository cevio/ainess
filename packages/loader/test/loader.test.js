import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import fs, { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  createFileRouteParser, importModules, loadModules, prepareModuleExtensions, prepareModulePaths,
  resolveModuleDirectory, resolveModuleFiles, scanModules,
} from '@ainess/loader'

/** @param {import('node:test').TestContext} t */
async function tempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainess-loader-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('resolves listed modules in order and skips symlinked children and missing entries', async (t) => {
  const directory = await tempDirectory(t)
  const release = join(directory, 'release')
  const nested = join(release, 'nested')
  const alias = join(directory, 'current')
  await mkdir(nested, { recursive: true })
  await symlink(release, alias, 'junction')
  await symlink(nested, join(release, 'alternate'), 'junction')
  await writeFile(join(release, 'a.task.mjs'), 'export default "a"')
  await writeFile(join(nested, 'b.task.mjs'), 'export default "b"')

  const files = await resolveModuleFiles({ directory: alias, suffix: 'task' }, [
    'nested/b.task.mjs', 'missing.task.mjs', 'a.task.mjs', 'alternate/b.task.mjs',
    'Nested/b.task.mjs', 'nested/B.task.mjs',
  ])
  assert.deepEqual(files.map(file => file.absolutePath), [join(alias, 'nested/b.task.mjs'), join(alias, 'a.task.mjs')])
  await rm(alias)
  const loaded = await importModules(files, value => value)
  assert.deepEqual(loaded.map(({ value }) => value), ['b', 'a'])
})

for (const entry of [scanModules, resolveModuleFiles]) {
  test(`${entry.name} pins a macOS module root after consecutive realpath failures`, async t => {
    const directory = await tempDirectory(t)
    const before = join(directory, 'before')
    const after = join(directory, 'after')
    const current = join(directory, 'current')
    const next = join(directory, 'next')
    const root = join(current, 'models')
    const name = 'status.task.mjs'
    for (const release of [before, after]) {
      await mkdir(join(release, 'models'), { recursive: true })
      await writeFile(join(release, 'models', name), `export default ${JSON.stringify(release)}`)
    }
    await symlink(before, current, 'junction')
    await symlink(after, next, 'junction')

    const failure = Object.assign(new Error('The module root moved'), { code: 'EINVAL', syscall: 'realpath' })
    const realpath = fs.realpath
    let calls = 0
    const mock = t.mock.method(fs, 'realpath', async (/** @type {Parameters<typeof realpath>} */ ...args) => {
      if (args[0] === root && ++calls <= 2) {
        if (process.platform === 'darwin' && calls === 2) await rename(next, current)
        throw failure
      }
      return realpath(...args)
    })
    syncBuiltinESMExports()
    t.after(() => {
      mock.mock.restore()
      syncBuiltinESMExports()
    })

    const pending = entry({ directory: root, suffix: 'task' }, [name])
    if (process.platform !== 'darwin') {
      await assert.rejects(pending, error => error === failure)
      assert.equal(calls, 1)
      return
    }

    const files = await pending
    assert.equal(calls, 3)
    assert.deepEqual(files.map(file => file.absolutePath), [join(root, name)])
    await rm(current)
    const loaded = await importModules(files, value => value)
    assert.deepEqual(loaded.map(({ value }) => value), [after])
  })
}

test('module root resolution preserves errors and limits retries to macOS realpath EINVAL', async t => {
  const root = await tempDirectory(t)
  const moved = Object.assign(new Error('Root moved'), { code: 'EINVAL', syscall: 'realpath' })
  const missing = Object.assign(new Error('Root missing'), { code: 'ENOENT', syscall: 'realpath' })
  const denied = Object.assign(new Error('Root inaccessible'), { code: 'EACCES', syscall: 'realpath' })
  const again = Object.assign(new Error('Root still moving'), { code: 'EINVAL', syscall: 'realpath' })
  const exhausted = Object.assign(new Error('Root lookup exhausted'), { code: 'EINVAL', syscall: 'realpath' })
  const readlink = Object.assign(new Error('Unrelated invalid argument'), { code: 'EINVAL', syscall: 'readlink' })
  const macOS = process.platform === 'darwin'
  let calls = 0
  /** @type {readonly Error[]} */
  let failures = []
  const realpath = fs.realpath
  const mock = t.mock.method(fs, 'realpath', async (/** @type {Parameters<typeof realpath>} */ ...args) => {
    if (args[0] === root) throw failures[calls++]
    return realpath(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })

  for (const [errors, expected, count] of /** @type {const} */ ([
    [[missing], missing, 1],
    [[denied], denied, 1],
    [[readlink], readlink, 1],
    [[moved, missing], moved, 2],
    [[moved, denied], denied, 2],
    [[moved, again, missing], moved, 3],
    [[moved, again, exhausted], exhausted, 3],
  ])) {
    failures = errors
    calls = 0
    await assert.rejects(resolveModuleDirectory(root), error => error === (macOS ? expected : errors[0]))
    assert.equal(calls, macOS ? count : 1)
  }

  failures = [moved, missing]
  calls = 0
  await assert.rejects(resolveModuleFiles({ directory: root, suffix: 'task' }, ['status.task.mjs']),
    error => error === moved)
  assert.equal(calls, macOS ? 2 : 1)
})

test('scans without executing modules and imports only the selected files', async (t) => {
  const directory = await tempDirectory(t)
  await Promise.all([
    writeFile(join(directory, 'echo.handler.mjs'), 'export default "echo"'),
    writeFile(join(directory, 'z.handler.mjs'), 'throw new Error("module executed")'),
  ])

  const files = await scanModules({ directory, suffix: 'handler' })
  assert.deepEqual(files.map(({ relativePath, stem }) => [relativePath, stem]), [
    ['echo.handler.mjs', 'echo'],
    ['z.handler.mjs', 'z'],
  ])
  const [selected] = await importModules(files.slice(0, 1), value => value)
  assert.equal(selected.file, files[0])
  assert.equal(selected.value, 'echo')
  await assert.rejects(importModules(files.slice(1), value => value), /z\.handler\.mjs.*module executed/)
})

test('module scans reject malformed JavaScript extension options', async (t) => {
  const directory = await tempDirectory(t)
  await writeFile(join(directory, 'echo.handler.mjs'), 'export default "echo"')
  for (const extensions of ['.mjs', [false]]) {
    await assert.rejects(Reflect.apply(scanModules, undefined, [{ directory, suffix: 'handler', extensions }]), {
      name: 'TypeError',
      message: /extensions.*array of strings/,
    })
  }
})

test('cancelling module decoding rejects with the signal reason before the next import', async (t) => {
  const directory = await tempDirectory(t)
  await Promise.all([
    writeFile(join(directory, 'a.handler.mjs'), 'export default "first"'),
    writeFile(join(directory, 'b.handler.mjs'), 'throw new Error("unexpected next import")'),
  ])
  const files = await scanModules({ directory, suffix: 'handler' })
  const controller = new AbortController()
  const reason = new Error('loader cancelled')
  await assert.rejects(importModules(files, async (value) => {
    assert.equal(value, 'first')
    await Promise.resolve()
    controller.abort(reason)
    return value
  }, controller.signal), (error) => error === reason)
})

test('a caller can stop waiting for a decoder while the decoder finishes independently', async (t) => {
  const directory = await tempDirectory(t)
  await writeFile(join(directory, 'a.handler.mjs'), 'export default "first"')
  await writeFile(join(directory, 'b.handler.mjs'), 'throw new Error("unexpected next import")')
  const files = await scanModules({ directory, suffix: 'handler' })
  for (const stopWaitingOnAbort of [false, true]) {
    const events = new EventEmitter()
    const started = once(events, 'decoding')
    let failDecoder = (/** @type {Error} */ _error) => {}
    const decoder = new Promise((_, reject) => { failDecoder = reject })
    const controller = new AbortController()
    const reason = new Error('loader cancelled')
    const decode = t.mock.fn(async (/** @type {unknown} */ value) => {
      events.emit('decoding')
      await decoder
      return value
    })
    const result = importModules(files, decode, controller.signal, { stopWaitingOnAbort })
    const cancelled = assert.rejects(result, (error) => error === reason).then(() => 'aborted')
    try {
      await started
      controller.abort(reason)
      const waiting = new Promise(resolve => setTimeout(resolve, 50, 'waiting'))
      assert.equal(await Promise.race([cancelled, waiting]), stopWaitingOnAbort ? 'aborted' : 'waiting')
    } finally {
      failDecoder(new Error('decoder finished later'))
      await cancelled
    }
    assert.equal(decode.mock.callCount(), 1)
  }
})

test('imports matching modules in relative path order and reuses the same API for handlers', async (t) => {
  const directory = await tempDirectory(t)
  const nested = join(directory, 'nested')
  const alias = join(directory, 'alias')
  await mkdir(nested)
  await Promise.all([
    writeFile(join(directory, 'package.json'), '{"type":"module"}'),
    writeFile(join(directory, 'z %.controller.js'), 'export default "last"'),
    writeFile(join(nested, 'index.controller.mjs'), 'export default "first"'),
    writeFile(join(nested, 'echo.handler.mjs'), 'export default { operation: "echo" }'),
    writeFile(join(directory, 'ignored.controller.d.ts'), 'declare const unused: unknown'),
    writeFile(join(directory, 'ignored.controller.js.map'), '{}'),
    writeFile(join(directory, 'ignored.controller.cjs'), 'throw new Error("excluded extension")'),
    symlink(nested, alias, 'junction'),
  ])

  const imported = await loadModules({ directory: pathToFileURL(directory), suffix: 'controller' }, async (value) => {
    assert.equal(typeof value, 'string')
    return value
  })
  assert.deepEqual(imported, [
    {
      file: {
        absolutePath: join(nested, 'index.controller.mjs'),
        relativePath: 'nested/index.controller.mjs',
        stem: 'nested/index',
      },
      value: 'first',
    },
    {
      file: { absolutePath: join(directory, 'z %.controller.js'), relativePath: 'z %.controller.js', stem: 'z %' },
      value: 'last',
    },
  ])

  const handlers = await loadModules({ directory: alias, suffix: 'handler', extensions: ['.mjs'] }, (value) => value)
  assert.deepEqual(handlers, [
    {
      file: {
        absolutePath: join(alias, 'echo.handler.mjs'),
        relativePath: 'echo.handler.mjs',
        stem: 'echo',
      },
      value: { operation: 'echo' },
    },
  ])
})

test('imports the release selected during scanning even if the directory link changes', async (t) => {
  const directory = await tempDirectory(t)
  const first = join(directory, 'release-one')
  const second = join(directory, 'release-two')
  const current = join(directory, 'current')
  await Promise.all([mkdir(first), mkdir(second)])
  await Promise.all([
    writeFile(join(first, 'status.task.mjs'), 'export default "first"'),
    writeFile(join(second, 'status.task.mjs'), 'export default "second"'),
  ])
  await symlink(first, current, 'junction')
  const files = await scanModules({ directory: current, suffix: 'task' })
  assert.equal(files[0].absolutePath, join(current, 'status.task.mjs'))

  await rm(current)
  await symlink(second, current, 'junction')

  const [loaded] = await importModules(files, value => value)
  assert.equal(loaded.value, 'first')
})

test('a new scan through a changed directory link imports the new release in the same process', async (t) => {
  const directory = await tempDirectory(t)
  const first = join(directory, 'release-one')
  const second = join(directory, 'release-two')
  const current = join(directory, 'current')
  await Promise.all([mkdir(first), mkdir(second)])
  await Promise.all([
    writeFile(join(first, 'status.task.mjs'), 'export default "first"'),
    writeFile(join(second, 'status.task.mjs'), 'export default "second"'),
    writeFile(join(second, 'added.task.mjs'), 'export default "added"'),
  ])
  await symlink(first, current, 'junction')
  const options = { directory: current, suffix: 'task' }
  const initial = await loadModules(options, value => value)
  assert.deepEqual(initial.map(({ value }) => value), ['first'])

  await rm(current)
  await symlink(second, current, 'junction')

  const updated = await loadModules(options, value => value)
  assert.deepEqual(updated.map(({ value }) => value), ['added', 'second'])
})

test('matches literal suffixes inside hidden directories and imports only regular files', async (t) => {
  const directory = await tempDirectory(t)
  const hidden = join(directory, '.group')
  await mkdir(hidden)
  await Promise.all([
    writeFile(join(hidden, '[id].handler[dev].mjs'), 'export default "hidden"'),
    writeFile(join(directory, 'index.handlerd.mjs'), 'throw new Error("different suffix")'),
    writeFile(join(directory, 'ignored.handler[dev].MJS'), 'throw new Error("different extension")'),
    mkdir(join(directory, 'dir.handler[dev].mjs')),
  ])

  const modules = await loadModules({ directory, suffix: 'handler[dev]' }, (value) => value)
  assert.deepEqual(modules.map(({ file, value }) => [file.relativePath, value]), [
    ['.group/[id].handler[dev].mjs', 'hidden'],
  ])
})

test('rejects missing directories and files used as scan roots', async (t) => {
  const directory = await tempDirectory(t)
  const file = join(directory, 'file')
  await writeFile(file, '')

  await assert.rejects(
    loadModules({ directory: join(directory, 'missing'), suffix: 'handler' }, (value) => value),
    { code: 'ENOENT' },
  )
  await assert.rejects(loadModules({ directory: file, suffix: 'handler' }, (value) => value), { code: 'ENOTDIR' })
})

test('reports unreadable nested directories before importing matches', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async (t) => {
  const directory = await tempDirectory(t)
  const blocked = join(directory, 'blocked')
  await mkdir(blocked, { mode: 0o000 })
  const decode = t.mock.fn()
  try {
    await writeFile(join(directory, 'echo.handler.mjs'), 'export default "echo"')
    await assert.rejects(loadModules({ directory, suffix: 'handler' }, decode), { code: 'EACCES' })
    assert.equal(decode.mock.callCount(), 0)
  } finally {
    await chmod(blocked, 0o700)
  }
})

test('identifies a matching file that lacks a default export', async (t) => {
  const directory = await tempDirectory(t)
  await writeFile(join(directory, 'missing.handler.mjs'), 'export const handler = 1')

  await assert.rejects(
    loadModules({ directory, suffix: 'handler' }, (value) => value),
    /missing\.handler\.mjs.*default export/,
  )
})

test('keeps import and decoder causes with their file paths', async (t) => {
  const directory = await tempDirectory(t)
  await writeFile(join(directory, 'broken.import.mjs'), 'throw new Error("module initialization failed")')
  await writeFile(join(directory, 'invalid.handler.mjs'), 'export default null')
  const invalidHandler = new TypeError('expected a handler')

  await assert.rejects(loadModules({ directory, suffix: 'import' }, (value) => value), (error) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /broken\.import\.mjs/)
    assert.ok(error.cause instanceof Error)
    assert.equal(error.cause.message, 'module initialization failed')
    return true
  })
  await assert.rejects(loadModules({ directory, suffix: 'handler' }, () => { throw invalidHandler }), (error) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /invalid\.handler\.mjs/)
    assert.equal(error.cause, invalidHandler)
    return true
  })
})

test('keeps a decoder failure when cancellation arrives after the wait has already rejected', async t => {
  const directory = await tempDirectory(t)
  await writeFile(join(directory, 'status.handler.mjs'), 'export default 1')
  const files = await scanModules({ directory, suffix: 'handler' })
  const failure = new Error('decoder rejected first')
  const cancellation = new AbortController()
  const loading = importModules(files, () => {
    queueMicrotask(() => queueMicrotask(() => cancellation.abort(new Error('owner stopped'))))
    return Promise.reject(failure)
  }, cancellation.signal, { stopWaitingOnAbort: true })

  await assert.rejects(loading, error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /Failed to load status\.handler\.mjs/)
    assert.equal(error.cause, failure)
    return true
  })
  assert.equal(cancellation.signal.aborted, true)
})

test('parses index, static, parameter and terminal catch-all segments', () => {
  const parse = createFileRouteParser()
  assert.deepEqual(parse('index'), [])
  assert.deepEqual(parse('users/[id]/index'), [
    { kind: 'static', value: 'users' },
    { kind: 'parameter', name: 'id' },
  ])
  assert.deepEqual(parse('users/[id]/files/[...parts]'), [
    { kind: 'static', value: 'users' },
    { kind: 'parameter', name: 'id' },
    { kind: 'static', value: 'files' },
    { kind: 'catch-all', name: 'parts' },
  ])
})

test('maps grouped directories with a portable prefix and keeps a literal index in the prefix', () => {
  assert.deepEqual(createFileRouteParser('/tenants/[tenant]/')('(staff)/users/(shared)/[id]'), [
    { kind: 'static', value: 'tenants' },
    { kind: 'parameter', name: 'tenant' },
    { kind: 'static', value: 'users' },
    { kind: 'parameter', name: 'id' },
  ])
  assert.deepEqual(createFileRouteParser('/api/index')('(staff)/index'), [
    { kind: 'static', value: 'api' },
    { kind: 'static', value: 'index' },
  ])
  assert.deepEqual(createFileRouteParser()('files/[...parts]/(shared)/index'), [
    { kind: 'static', value: 'files' },
    { kind: 'catch-all', name: 'parts' },
  ])
})

test('rejects ambiguous file paths and parameter names', () => {
  const parse = createFileRouteParser()
  for (const stem of [
    '../index', 'users//index', '/root', 'users/user-[id]', 'files/[[...parts]]', 'users/:id', '(staff)',
  ]) {
    assert.throws(() => parse(stem), TypeError, stem)
  }
  assert.throws(() => parse('files/[...parts]/edit'), /final segment/)
  assert.throws(() => parse('users/[id]/[...id]'), /duplicate parameter/)
  assert.throws(() => parse('users/[__proto__]'), /invalid parameter/)
  assert.throws(
    () => createFileRouteParser('/teams/[id]')('(staff)/[id]', '(staff)/[id].controller.mjs'),
    /\(staff\)\/\[id\]\.controller\.mjs.*duplicate parameter/,
  )
})

test('shares validated route prefixes and still checks each file against the prefix', () => {
  const parse = createFileRouteParser('/teams/[team]', 'controller prefix')
  const first = parse('members/[id]', 'members/[id].controller.mjs')
  assert.deepEqual(first, [
    { kind: 'static', value: 'teams' }, { kind: 'parameter', name: 'team' },
    { kind: 'static', value: 'members' }, { kind: 'parameter', name: 'id' },
  ])
  assert.equal(Reflect.set(first[0], 'value', 'other'), false)
  assert.deepEqual(parse('index'), first.slice(0, 2))
  assert.throws(() => parse('[team]', 'duplicate.controller.mjs'), /duplicate\.controller\.mjs.*duplicate parameter/)
  const tail = createFileRouteParser('/files/[...parts]')
  assert.equal(tail('index').at(-1)?.kind, 'catch-all')
  assert.throws(() => tail('edit'), /final segment/)
  assert.throws(() => createFileRouteParser('missing-slash', 'controller prefix'), /controller prefix/)
})

test('prepared extension and path lists can be reused without sharing mutable input', async (t) => {
  const directory = await tempDirectory(t)
  await writeFile(join(directory, 'status.task.mjs'), 'export default 1')
  const input = ['.mjs']
  const extensions = prepareModuleExtensions(input)
  input[0] = '.txt'
  const paths = prepareModulePaths(['status.task.mjs', 'status.task.mjs'], { unique: true })
  assert.ok(Object.isFrozen(extensions))
  assert.ok(Object.isFrozen(paths))
  assert.deepEqual(paths, ['status.task.mjs'])
  const options = { directory, suffix: 'task', extensions }
  assert.equal((await scanModules(options)).length, 1)
  assert.equal((await resolveModuleFiles(options, paths)).length, 1)
  assert.throws(() => prepareModuleExtensions([null]), /extensions.*array of strings/)
  assert.throws(() => prepareModulePaths(new Array(1)), /paths.*array of strings/)
})
