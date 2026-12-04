import { watch, type FSWatcher } from 'node:fs'
import { lstat, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { containsPath, resolveModelSourcePaths, type ModelDirectoryConfig } from './config.js'
import { resolveExistingPath } from './files.js'
import { isGeneratedFileLockOrTemporary, resolveGeneratedFile } from './generated-file.js'

interface WatchTarget {
  readonly directory: string
  readonly missingUnder?: string
}

interface WatchedSource {
  readonly target: WatchTarget
  readonly revision: number
  readonly watchers: readonly FSWatcher[]
  readonly binding?: { directory: string; output: string; declaration?: string }
}

function readExistingLink(path: string): Promise<string | undefined> {
  return readlink(path).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== 'ENOENT' && cause.code !== 'EINVAL') throw cause
    return undefined
  })
}

async function resolveWatchTarget(path: string): Promise<WatchTarget> {
  try {
    return { directory: await realpath(path) }
  } catch (error) {
    const parent = dirname(path)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error
    const link = await readExistingLink(path)
    const ancestor = await resolveWatchTarget(parent)
    // A dangling link can still tell us where the target will be recreated.
    if (link) return resolveWatchTarget(resolve(ancestor.directory, link))
    return { directory: join(ancestor.directory, basename(path)), missingUnder: ancestor.missingUnder ?? ancestor.directory }
  }
}

function sameTarget(left: WatchTarget | undefined, right: WatchTarget): boolean {
  return left?.directory === right.directory && left.missingUnder === right.missingUnder
}

function ignoreMissing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error
}

async function linkedWatchEntries(directory: string): Promise<Set<string>> {
  const entries = new Set<string>()
  const paths = new Set([directory])
  // Walk the parents of the configured directory and of every link target.
  for (const path of paths) {
    const parent = dirname(path)
    if (parent === path) continue
    paths.add(parent)
    const entry = await lstat(path).catch(ignoreMissing)
    if (path !== directory && entry && !entry.isSymbolicLink()) continue
    const realParent = await resolveExistingPath(parent)
    if (!realParent) continue
    const location = join(realParent, basename(path))
    entries.add(location)
    if (entry?.isSymbolicLink()) {
      const linked = await readExistingLink(location)
      if (linked) paths.add(resolve(realParent, linked))
    }
  }
  return entries
}

export async function watchModelDirectory(
  { sourceRoot, typegen }: ModelDirectoryConfig,
  generate: (file: string, directory: string, isCurrent: () => Promise<boolean>) => Promise<void>,
  reportError: (error: unknown) => void,
): Promise<() => Promise<void>> {
  await realpath(sourceRoot)
  let source: WatchedSource | undefined
  let sourceRevision = 0
  let target: WatchTarget | undefined
  let modelEntries: ReadonlySet<string> = new Set()
  let externalWatchers: readonly FSWatcher[] = []
  let modelEntriesChanged = false
  let declarationChanged = false
  let closed = false
  let timeout: NodeJS.Timeout | undefined
  let refresh = Promise.resolve()

  // Keep reporting failures out of the serial refresh queue and the native watcher's error event.
  const report = (error: unknown) => {
    void Promise.resolve().then(() => reportError(error)).catch((cause) => {
      process.emitWarning(new AggregateError([error, cause], 'Model watch error reporter failed'))
    })
  }

  function watchTarget(
    { directory, missingUnder }: WatchTarget,
    onEntryChange: (renamed: boolean) => void,
    onContentsChange: (path: string | undefined, renamed: boolean) => void,
    { entries = new Set<string>(), recursiveRoot }: { entries?: Set<string>; recursiveRoot?: string } = {},
  ): FSWatcher[] | undefined {
    const anchor = missingUnder ?? dirname(directory)
    const segment = relative(anchor, directory).split(sep)[0]
    if (segment && (!recursiveRoot || !containsPath(recursiveRoot, anchor))) entries.add(join(anchor, segment))

    const parents = new Map<string, Set<string>>()
    for (const entry of entries) {
      const parent = dirname(entry)
      if (recursiveRoot && containsPath(recursiveRoot, parent)) continue
      const names = parents.get(parent) ?? new Set([basename(parent)])
      names.add(basename(entry))
      parents.set(parent, names)
    }
    const watches: FSWatcher[] = []
    try {
      for (const [parent, names] of parents) {
        watches.push(watch(parent, (event, filename) => {
          if (!filename || names.has(filename)) onEntryChange(!filename || event === 'rename')
        }))
      }
      if (!missingUnder && (!recursiveRoot || !containsPath(recursiveRoot, directory))) {
        watches.push(watch(directory, { recursive: true }, (event, filename) => {
          onContentsChange(filename ? resolve(directory, filename) : undefined, !filename || event === 'rename')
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
    // Check for missed startup events after the generation that attached these watchers.
    if (watches.length) void refresh.then(scheduleRefresh)
    return watches
  }

  function sourceEntryChanged(renamed: boolean) {
    if (renamed) sourceRevision += 1
    scheduleRefresh()
  }

  function resetTarget() {
    for (const watcher of externalWatchers) watcher.close()
    externalWatchers = []
    modelEntries = new Set()
    modelEntriesChanged = false
    target = undefined
  }

  async function watchSource(next: WatchTarget, revision: number) {
    const physicalRoot = next.directory
    const { directory, output } = resolveModelSourcePaths({ sourceRoot, typegen }, physicalRoot)
    const entries = await linkedWatchEntries(sourceRoot)
    let binding: WatchedSource['binding']
    if (!next.missingUnder) {
      if (!(await stat(physicalRoot)).isDirectory()) {
        throw new Error(`Model source root is not a directory: ${sourceRoot}`)
      }
      binding = { directory, output }
    }
    if (closed || revision !== sourceRevision) return
    const watchers = watchTarget(
      next,
      sourceEntryChanged,
      (path, renamed) => {
        let changed = renamed
        if (path) {
          if (isDeclarationEvent(path, binding?.declaration)
            || isDeclarationEvent(resolve(sourceRoot, relative(physicalRoot, path)), binding?.declaration)) return
          const affectsModels = [directory, target?.directory].some(candidate => candidate !== undefined
            && (containsPath(candidate, path) || containsPath(path, candidate)))
          changed = renamed && (containsPath(path, directory)
            || Array.from(modelEntries).some(entry => containsPath(path, entry)))
          if (!affectsModels && !changed) return
        }
        if (changed) modelEntriesChanged = true
        scheduleRefresh()
      },
      { entries },
    )
    if (!watchers) return
    for (const watcher of source?.watchers ?? []) watcher.close()
    resetTarget()
    source = { target: next, revision, watchers, binding }
  }

  // Native events may report the target directory even if the declaration was configured through a link.
  function isDeclarationEvent(path: string, declaration?: string): boolean {
    return path === typegen.output || path === declaration || isGeneratedFileLockOrTemporary(typegen.output, path)
      || (declaration !== undefined && isGeneratedFileLockOrTemporary(declaration, path))
  }

  async function regenerate() {
    declarationChanged = false
    const revision = sourceRevision
    const root = await resolveWatchTarget(sourceRoot)
    if (closed || revision !== sourceRevision) return
    if (source?.revision !== revision || !sameTarget(source.target, root)) await watchSource(root, revision)
    if (closed || revision !== sourceRevision || source?.revision !== revision || !sameTarget(source.target, root)) return
    const binding = source.binding
    if (!binding) return

    const { directory, output } = binding
    const next = await resolveWatchTarget(directory)
    if (closed || revision !== sourceRevision) return
    if (!sameTarget(target, next) || modelEntriesChanged) {
      modelEntriesChanged = false
      const entries = await linkedWatchEntries(directory)
      if (closed || revision !== sourceRevision) return
      const watches = watchTarget(
        next,
        renamed => {
          if (renamed) modelEntriesChanged = true
          scheduleRefresh()
        },
        path => {
          if (!path || !isDeclarationEvent(path, binding.declaration)) scheduleRefresh()
        },
        { entries, recursiveRoot: root.directory },
      )
      if (!watches) {
        modelEntriesChanged = true
        return
      }
      for (const watcher of externalWatchers) watcher.close()
      externalWatchers = watches
      modelEntries = entries
      target = next
    }
    const outputDirectory = dirname(output)
    const outputInSourceRoot = outputDirectory === root.directory
    const resolvedOutput = outputInSourceRoot ? outputDirectory : await resolveExistingPath(outputDirectory)
    const declaration = resolvedOutput ? join(resolvedOutput, basename(output)) : await resolveGeneratedFile(output)
    if (closed || revision !== sourceRevision) return
    binding.declaration = declaration
    const isCurrent = async () => {
      if (revision !== sourceRevision) return false
      const active = await resolveExistingPath(sourceRoot)
      if (revision !== sourceRevision) return false
      if (active !== root.directory) {
        sourceEntryChanged(true)
        return false
      }
      if (outputInSourceRoot) return true
      const currentOutput = await resolveExistingPath(outputDirectory)
      if (revision !== sourceRevision) return false
      if (currentOutput === dirname(declaration)) return true
      declarationChanged = true
      scheduleRefresh()
      return false
    }
    try {
      await generate(declaration, directory, isCurrent)
    } catch (error) {
      if (await isCurrent()) throw error
    }
  }

  function scheduleRefresh() {
    if (closed) return
    clearTimeout(timeout)
    timeout = setTimeout(() => {
      refresh = refresh.then(() => closed ? undefined : regenerate()).catch(report)
    }, 50)
  }

  const close = async () => {
    closed = true
    for (const watcher of source?.watchers ?? []) watcher.close()
    resetTarget()
    clearTimeout(timeout)
    await refresh
  }

  const initial = (async () => {
    let revision: number
    do {
      revision = sourceRevision
      await regenerate()
    } while (declarationChanged || revision !== sourceRevision)
  })()
  refresh = initial.catch(() => {})
  try {
    await initial
    return close
  } catch (error) {
    await close()
    throw error
  }
}
