import { randomUUID } from 'node:crypto'
import fs, { type BigIntStats, type NoParamCallback, type TimeLike } from 'node:fs'
import { lstat, mkdir, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import lockfile from 'proper-lockfile'
import { readModelConfig, resolveModelSourcePaths, type ModelDirectoryConfig } from './config.js'
import { writeModelDeclaration } from './declaration.js'
import { scanModelFiles } from './files.js'
import { generatedFileLockPath, readGeneratedFile, resolveGeneratedFile } from './generated-file.js'
import { runtimeModelPaths, scanRuntimeModels, writeModelManifest } from './manifest.js'
import { watchModelDirectory } from './watch.js'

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
    async assertOwned() {
      if (!sameDirectory(created, await readIdentity())) throw lost()
    },
  }
}

async function withDeclarationLock<T>(file: string, work: (assertLocked: () => Promise<void>) => Promise<T>): Promise<T> {
  const parent = dirname(file)
  const selected = await selectDirectory(parent)
  const path = generatedFileLockPath(selected.path, selected.stats)
  const lease = declarationLease(path)
  let compromised: Error | undefined
  const release = await lockfile.lock(`${path}.${randomUUID()}`, {
    realpath: false,
    lockfilePath: path,
    retries: { retries: 25, minTimeout: 25, maxTimeout: 500 },
    fs: lease.fs,
    onCompromised(error) { compromised = error },
  })
  const assertLocked = async () => {
    if (compromised) throw compromised
    if (!await stillSelected(parent, selected)) {
      throw new Error(`Model declaration directory ${parent} changed while holding its lock`)
    }
    await lease.assertOwned()
    if (compromised) throw compromised
  }
  try {
    await assertLocked()
    return await work(assertLocked)
  } finally {
    if (!compromised) await release()
  }
}

async function readModelSelection(config: ModelDirectoryConfig, directory: string | undefined) {
  const files = directory === undefined ? [] : await scanModelFiles({ ...config.typegen, directory })
  const relativePaths = files.map(file => file.relativePath)
  return {
    sources: relativePaths.map(path => join(config.typegen.directory, path)),
    paths: runtimeModelPaths(relativePaths, config.loader),
  }
}

interface DirectorySelection {
  readonly path: string
  readonly stats: BigIntStats
}

async function selectDirectory(location: string): Promise<DirectorySelection> {
  const path = await realpath(location)
  return { path, stats: await stat(path, { bigint: true }) }
}

function findDirectory(location: string): Promise<DirectorySelection | undefined> {
  return selectDirectory(location).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

async function stillSelected(location: string, selection: DirectorySelection | undefined): Promise<boolean> {
  const current = await findDirectory(location)
  return current?.path === selection?.path
    && current?.stats.dev === selection?.stats.dev && current?.stats.ino === selection?.stats.ino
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
  const { sources, paths, declaration } = await withDeclarationLock(file, async assertLocked => {
    await assertCurrentSource()
    const { sources, paths } = await readModelSelection(config, modelDirectory?.path)
    const declaration = await writeModelDeclaration(file, dirname(lexicalOutput), sources, paths, {
      stageInParent: true,
      async beforeCommit() {
        await assertCurrentSource()
        await assertLocked()
      },
    })
    return { sources, paths, declaration }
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
        const currentSelection = await readModelSelection(config, modelDirectory?.path)
        if (!isDeepStrictEqual(currentSelection.sources, sources)) {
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
  return watchModelDirectory(config, async (file, directory, isCurrent) => {
    await withDeclarationLock(file, async assertLocked => {
      const { sources, paths } = await readModelSelection(config, directory)
      if (!await isCurrent()) return
      await writeModelDeclaration(file, dirname(config.typegen.output), sources, paths, { beforeCommit: assertLocked })
      if (await isCurrent()) await writeModelManifest(config.loader.directory, 'development', paths, assertLocked)
    })
  }, reportError)
}
