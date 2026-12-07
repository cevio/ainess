import { randomUUID } from 'node:crypto'
import fs, { type BigIntStats, type NoParamCallback, type TimeLike } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import lockfile from 'proper-lockfile'
import { readModelConfig, resolveModelSourcePaths, type ModelDirectoryConfig } from './config.js'
import { writeModelDeclaration } from './declaration.js'
import { findDirectory, sameDirectory, scanModelFiles, selectDirectory, type DirectorySelection } from './files.js'
import { generatedFileLockPath, readGeneratedFile, resolveGeneratedFile } from './generated-file.js'
import { runtimeModelPaths, scanRuntimeModels, writeModelManifest } from './manifest.js'
import { watchModelDirectory } from './watch.js'

class DeclarationDirectoryChangedError extends Error {
  constructor(path: string) {
    super(`Model declaration directory ${path} changed while holding its lock`)
  }
}

function declarationLease(path: string) {
  let created: BigIntStats | undefined
  let observed: BigIntStats | undefined
  const sameDirectory = (expected: BigIntStats | undefined, current: BigIntStats | undefined) =>
    expected !== undefined && current?.dev === expected.dev && current.ino === expected.ino
  const lost = (code = 'ECOMPROMISED') => Object.assign(new Error(`Model declaration lock ${path} is no longer held`), { code })
  const readIdentity = (location = path) => lstat(location, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  function whileOwned(action: () => void, onLost: () => void, onError: NoParamCallback): void {
    const expected = created
    void readIdentity().then(current => sameDirectory(expected, current) ? action() : onLost(), onError)
  }
  return {
    fs: {
      ...fs,
      mkdir(path: string, callback: NoParamCallback) {
        created = undefined
        observed = undefined
        fs.mkdir(path, error => {
          if (error) return callback(error)
          // Bind ownership before proper-lockfile probes the mtime or returns the acquired lock.
          void readIdentity().then(current => {
            if (!current?.isDirectory()) return callback(lost('ENOENT'))
            created = current
            callback(null)
          }, callback)
        })
      },
      stat(path: string, callback: (error: NodeJS.ErrnoException | null, stats?: BigIntStats) => void) {
        const expected = created
        void readIdentity(path).then(current => {
          if (!current || (expected && !sameDirectory(expected, current))) return callback(lost('ENOENT'))
          if (!expected) observed = current
          callback(null, current)
        }, callback)
      },
      rmdir(path: string, callback: NoParamCallback) {
        if (created) return whileOwned(() => fs.rmdir(path, callback), () => callback(null), callback)
        // A contender may have replaced or refreshed the lock since proper-lockfile checked its age.
        try {
          const current = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false })
          if (current) {
            if (!sameDirectory(observed, current) || observed?.mtimeNs !== current.mtimeNs) {
              return callback(lost('ELOCKED'))
            }
            fs.rmdirSync(path)
          }
        } catch (error) {
          return callback(error as NodeJS.ErrnoException)
        }
        callback(null)
      },
      rmdirSync(path: string) {
        if (sameDirectory(created, fs.lstatSync(path, { bigint: true, throwIfNoEntry: false }))) fs.rmdirSync(path)
      },
      utimes(path: string, atime: TimeLike, mtime: TimeLike, callback: NoParamCallback) {
        whileOwned(() => fs.utimes(path, atime, mtime, callback), () => callback(lost('ENOENT')), callback)
      },
    },
    async checkOwnership() {
      if (!sameDirectory(created, await readIdentity())) return lost()
    },
  }
}

async function withDeclarationLock<T>(file: string, work: (assertLocked: () => Promise<void>) => Promise<T>): Promise<T> {
  const parent = dirname(file)
  const selected = await findDirectory(parent)
  if (!selected) throw new DeclarationDirectoryChangedError(parent)
  const path = generatedFileLockPath(selected.path, selected.stats)
  const lease = declarationLease(path)
  let compromised: Error | undefined
  const assertSelected = async () => {
    if (!await stillSelected(parent, selected)) throw new DeclarationDirectoryChangedError(parent)
  }
  const release = await acquireDeclarationLock(`${path}.${randomUUID()}`, {
    realpath: false,
    lockfilePath: path,
    fs: lease.fs,
    onCompromised(error) { compromised = error },
  }).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') await assertSelected()
    throw error
  })
  const assertLocked = async () => {
    await assertSelected()
    let loss = compromised ?? await lease.checkOwnership()
    loss ??= compromised
    if (loss) {
      // A directory move can also make the lock disappear from its former path.
      await assertSelected()
      throw loss
    }
  }
  try {
    await assertLocked()
    return await work(assertLocked)
  } finally {
    if (!compromised) await release()
  }
}

async function acquireDeclarationLock(path: string, options: lockfile.LockOptions): Promise<() => Promise<void>> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await lockfile.lock(path, options)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ELOCKED' || attempt === 25) throw error
      await delay(Math.min(25 * 2 ** attempt, 500))
    }
  }
}

async function scanModelSourcePaths(config: ModelDirectoryConfig, directory: string | undefined) {
  const files = directory === undefined ? [] : await scanModelFiles({ ...config.typegen, directory })
  return files.map(file => file.relativePath)
}

function modelSelection(config: ModelDirectoryConfig, relativePaths: readonly string[]) {
  return {
    sources: relativePaths.map(path => join(config.typegen.directory, path)),
    paths: runtimeModelPaths(relativePaths, config.loader),
  }
}

async function stillSelected(location: string, selection: DirectorySelection | undefined): Promise<boolean> {
  return sameDirectory(await findDirectory(location), selection)
}

export async function prepareModelBuild(location: string | URL): Promise<() => Promise<void>> {
  const config = await readModelConfig(location)
  const root = await selectDirectory(config.sourceRoot)
  if (!root.stats.isDirectory()) {
    throw new Error(`Model source root is not a directory: ${config.sourceRoot}`)
  }
  const { directory, output } = resolveModelSourcePaths(config, root.path)
  const modelDirectory = await findDirectory(directory)
  const lexicalOutput = config.typegen.output
  const assertCurrentSource = async () => {
    if (!await stillSelected(config.sourceRoot, root)) {
      throw new Error(`Model source root ${config.sourceRoot} changed during the build`)
    }
    if (!await stillSelected(directory, modelDirectory)) {
      throw new Error(`Model source directory ${config.typegen.directory} changed during the build`)
    }
  }
  await assertCurrentSource()
  const file = await resolveGeneratedFile(output)
  const { sourcePaths, paths, declaration } = await withDeclarationLock(file, async assertLocked => {
    await assertCurrentSource()
    const sourcePaths = await scanModelSourcePaths(config, modelDirectory?.path)
    const { sources, paths } = modelSelection(config, sourcePaths)
    const declaration = await writeModelDeclaration(file, dirname(lexicalOutput), sources, paths, {
      stageInParent: true,
      async beforeCommit() {
        await assertCurrentSource()
        await assertLocked()
      },
    })
    return { sourcePaths, paths, declaration }
  })
  return async () => {
    await assertCurrentSource()
    const current = await resolveGeneratedFile(output)
    await withDeclarationLock(current, async assertLocked => {
      await assertCurrentSource()
      const runtimePath = config.loader.directory
      const runtime = await findDirectory(runtimePath)
      await scanRuntimeModels({ ...config.loader, directory: runtime?.path ?? runtimePath }, paths)
      if (await readGeneratedFile(current) !== declaration) {
        throw new Error(`Model declaration ${lexicalOutput} changed after preparing the build`)
      }
      if (!runtime && paths.length) throw new Error(`Model runtime directory ${runtimePath} changed during the build`)
      if (!runtime) await mkdir(runtimePath, { recursive: true })
      const selected = runtime ?? await selectDirectory(runtimePath)
      const assertRuntime = async () => {
        if (!await stillSelected(selected.path, selected)) {
          throw new Error(`Model runtime directory ${runtimePath} changed during the build`)
        }
      }
      await assertRuntime()
      await writeModelManifest(selected.path, 'production', paths, async () => {
        await assertCurrentSource()
        const currentSourcePaths = await scanModelSourcePaths(config, modelDirectory?.path)
        if (!isDeepStrictEqual(currentSourcePaths, sourcePaths)) {
          throw new Error('Model source files changed after preparing the build. Prepare and build again.')
        }
        await assertCurrentSource()
        await assertRuntime()
        await assertLocked()
      })
    })
  }
}

export async function watchModelTypes(
  location: string | URL,
  reportError: (error: unknown) => void = console.error,
): Promise<() => Promise<void>> {
  const config = await readModelConfig(location)
  return watchModelDirectory(config, async (file, directory, assertCurrent) => {
    try {
      await withDeclarationLock(file, async assertLocked => {
        const { sources, paths } = modelSelection(config, await scanModelSourcePaths(config, directory))
        const beforeCommit = async () => {
          await assertLocked()
          await assertCurrent()
        }
        await assertCurrent()
        await writeModelDeclaration(file, dirname(config.typegen.output), sources, paths, {
          beforeCommit, stageInParent: true,
        })
        await writeModelManifest(config.loader.directory, 'development', paths, beforeCommit)
      })
      return true
    } catch (error) {
      if (error instanceof DeclarationDirectoryChangedError) return false
      throw error
    }
  }, reportError)
}
