import { watch, type FSWatcher } from 'node:fs'
import { readlink, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { containsPath, type ModelDirectoryConfig } from './config.js'
import { generatedFileLockPath, resolveGeneratedFile } from './generated-file.js'

interface WatchTarget {
  readonly directory: string
  readonly missingUnder?: string
}

async function resolveWatchTarget(path: string): Promise<WatchTarget> {
  try {
    return { directory: await realpath(path) }
  } catch (error) {
    const parent = dirname(path)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error
    // A dangling link can still tell us where the target will be recreated.
    const link = await readlink(path).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== 'ENOENT' && cause.code !== 'EINVAL') throw cause
      return undefined
    })
    if (link) return resolveWatchTarget(resolve(parent, link))
    const ancestor = await resolveWatchTarget(parent)
    return { directory: join(ancestor.directory, basename(path)), missingUnder: ancestor.missingUnder ?? ancestor.directory }
  }
}

export async function watchModelDirectory(
  { sourceRoot, typegen }: ModelDirectoryConfig,
  generate: (file: string) => Promise<void>,
  reportError: (error: unknown) => void,
): Promise<() => Promise<void>> {
  const physicalRoot = await realpath(sourceRoot)
  const configuredDirectory = resolve(physicalRoot, relative(sourceRoot, typegen.directory))
  const declaration = await resolveGeneratedFile(typegen.output)
  // Native events may report the target directory, even if the declaration was configured through an alias.
  const locks = [typegen.output, declaration].map(generatedFileLockPath)
  const isDeclarationEvent = (path: string) => path === declaration || path === typegen.output
    || locks.some(lock => containsPath(lock, path))
  let closed = false
  let timeout: NodeJS.Timeout | undefined
  let refresh = Promise.resolve()
  let target: WatchTarget | undefined
  let externalWatchers: FSWatcher[] = []
  let externalRenamed = false

  // Keep reporting failures out of the serial refresh queue and the native watcher's error event.
  const report = (error: unknown) => {
    void Promise.resolve().then(() => reportError(error)).catch((cause) => {
      process.emitWarning(new AggregateError([error, cause], 'Model watch error reporter failed'))
    })
  }

  function watchExternal({ directory, missingUnder }: WatchTarget): FSWatcher[] | undefined {
    if (containsPath(physicalRoot, directory)) return []
    const anchor = missingUnder ?? dirname(directory)
    const segment = relative(anchor, directory).split(sep)[0]
    const watches: FSWatcher[] = []
    try {
      if (segment && !containsPath(physicalRoot, anchor)) {
        watches.push(watch(anchor, (event, filename) => {
          if (filename && filename !== segment && filename !== basename(anchor)) return
          if (!filename || event === 'rename') externalRenamed = true
          scheduleRefresh()
        }))
      }
      if (!missingUnder) {
        watches.push(watch(directory, { recursive: true }, (_event, filename) => {
          if (!filename || !isDeclarationEvent(resolve(directory, filename))) scheduleRefresh()
        }))
      }
    } catch (error) {
      for (const watcher of watches) watcher.close()
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // The directory changed between resolving it and opening the watcher.
      scheduleRefresh()
      return undefined
    }
    for (const watcher of watches) watcher.on('error', report)
    return watches
  }

  async function regenerate() {
    const next = await resolveWatchTarget(configuredDirectory)
    if (closed) return
    if (next.directory !== target?.directory || next.missingUnder !== target?.missingUnder || externalRenamed) {
      externalRenamed = false
      const watches = watchExternal(next)
      if (!watches) {
        externalRenamed = true
        return
      }
      for (const watcher of externalWatchers) watcher.close()
      externalWatchers = watches
      target = next
    }
    await generate(declaration)
  }

  function scheduleRefresh() {
    if (closed) return
    clearTimeout(timeout)
    timeout = setTimeout(() => {
      refresh = refresh.then(() => closed ? undefined : regenerate()).catch(report)
    }, 50)
  }

  const watcher = watch(physicalRoot, { recursive: true }, (_event, filename) => {
    if (filename) {
      const path = resolve(physicalRoot, filename)
      if (isDeclarationEvent(path) || isDeclarationEvent(resolve(sourceRoot, filename))) return
      const affectsModels = [configuredDirectory, target?.directory].some(directory => directory !== undefined
        && (containsPath(directory, path) || containsPath(path, directory)))
      if (!affectsModels) return
    }
    scheduleRefresh()
  })
  watcher.on('error', report)

  const close = async () => {
    closed = true
    watcher.close()
    for (const external of externalWatchers) external.close()
    clearTimeout(timeout)
    await refresh
  }

  const initial = regenerate()
  refresh = initial.catch(() => {})
  try {
    await initial
    return close
  } catch (error) {
    await close()
    throw error
  }
}
