import { watch, type FSWatcher } from 'node:fs'
import { lstat, readlink } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { resolveModuleDirectory } from '@ainess/loader'
import { containsPath, resolveModelSourcePaths, type ModelDirectoryConfig } from './config.js'
import { findDirectory, resolveExistingPath, sameDirectory, selectDirectory, type DirectorySelection } from './files.js'
import { isGeneratedFileLockOrTemporary, resolveGeneratedFile } from './generated-file.js'

const maxStabilizationAttempts = 8
const superseded = Symbol('Superseded Model watch refresh')

type WatchTarget = (DirectorySelection & { readonly missingUnder?: undefined })
  | { readonly path: string; readonly missingUnder: string; readonly stats?: undefined }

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
    return await selectDirectory(path)
  } catch (error) {
    const parent = dirname(path)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error
    const link = await readExistingLink(path)
    const ancestor = await resolveWatchTarget(parent)
    // A dangling link can still tell us where the target will be recreated.
    if (link) return resolveWatchTarget(resolve(ancestor.path, link))
    return { path: join(ancestor.path, basename(path)), missingUnder: ancestor.missingUnder ?? ancestor.path }
  }
}

function sameTarget(left: WatchTarget | undefined, right: WatchTarget): boolean {
  return left?.missingUnder === right.missingUnder && sameDirectory(left, right)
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
  generate: (file: string, directory: string | undefined, assertCurrent: () => Promise<void>) => Promise<boolean>,
  reportError: (error: unknown) => void,
): Promise<() => Promise<void>> {
  await resolveModuleDirectory(sourceRoot)
  let source: WatchedSource | undefined
  let sourceRevision = 0
  let target: WatchTarget | undefined
  let modelEntries: ReadonlySet<string> = new Set()
  let externalWatchers: readonly FSWatcher[] = []
  let modelEntriesChanged = false
  let attachedWatchers = false
  let initialized = false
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
    { path: directory, missingUnder }: WatchTarget,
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
      // Retry this refresh using the newly observed directory.
      return undefined
    }
    for (const watcher of watches) watcher.on('error', report)
    if (watches.length) attachedWatchers = true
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
    const physicalRoot = next.path
    const { directory, output } = resolveModelSourcePaths({ sourceRoot, typegen }, physicalRoot)
    const entries = await linkedWatchEntries(sourceRoot)
    let binding: WatchedSource['binding']
    if (next.stats) {
      if (!next.stats.isDirectory()) {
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
          const affectsModels = [directory, target?.path].some(candidate => candidate !== undefined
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

  async function regenerate(): Promise<boolean> {
    const revision = sourceRevision
    const root = await resolveWatchTarget(sourceRoot)
    if (closed || revision !== sourceRevision) return false
    if (source?.revision !== revision || !sameTarget(source.target, root)) await watchSource(root, revision)
    if (closed || revision !== sourceRevision || source?.revision !== revision || !sameTarget(source.target, root)) {
      return false
    }
    const binding = source.binding
    if (!binding) return initialized

    const { directory, output } = binding
    const next = await resolveWatchTarget(directory)
    if (closed || revision !== sourceRevision) return false
    if (!sameTarget(target, next) || modelEntriesChanged) {
      modelEntriesChanged = false
      const entries = await linkedWatchEntries(directory)
      if (closed || revision !== sourceRevision) return false
      const watches = watchTarget(
        next,
        renamed => {
          if (renamed) modelEntriesChanged = true
          scheduleRefresh()
        },
        path => {
          if (!path || !isDeclarationEvent(path, binding.declaration)) scheduleRefresh()
        },
        { entries, recursiveRoot: root.path },
      )
      if (!watches) {
        modelEntriesChanged = true
        return false
      }
      for (const watcher of externalWatchers) watcher.close()
      externalWatchers = watches
      modelEntries = entries
      target = next
    }
    const outputDirectory = dirname(output)
    const outputInSourceRoot = outputDirectory === root.path
    const selectedModels = next.stats ? next : undefined
    const resolvedOutput = outputInSourceRoot ? outputDirectory : await resolveExistingPath(outputDirectory)
    const declaration = resolvedOutput ? join(resolvedOutput, basename(output)) : await resolveGeneratedFile(output)
    if (closed || revision !== sourceRevision) return false
    binding.declaration = declaration
    const isCurrent = async () => {
      if (revision !== sourceRevision) return false
      const active = await findDirectory(sourceRoot)
      if (revision !== sourceRevision) return false
      if (!sameDirectory(active, root)) {
        sourceRevision += 1
        return false
      }
      const currentModels = directory === root.path ? active : await findDirectory(directory)
      if (!sameDirectory(currentModels, selectedModels) || modelEntriesChanged) return false
      const currentOutput = outputInSourceRoot ? active?.path : await resolveExistingPath(outputDirectory)
      return revision === sourceRevision && !modelEntriesChanged && currentOutput === dirname(declaration)
    }
    try {
      const published = await generate(declaration, selectedModels?.path, async () => {
        if (!await isCurrent()) throw superseded
      })
      if (!published) return false
      initialized = true
      return true
    } catch (error) {
      if (error === superseded) return false
      if (await isCurrent()) throw error
      report(error)
      return false
    }
  }

  async function refreshModels(): Promise<void> {
    attachedWatchers = false
    for (let attempt = 0; attempt < maxStabilizationAttempts; attempt++) {
      if (closed) return
      if (await regenerate()) {
        // Catch events that occurred while opening or rebinding a native watcher.
        if (attachedWatchers) scheduleRefresh()
        return
      }
    }
    throw new Error(`Model directory watcher could not stabilize after ${maxStabilizationAttempts} attempts`)
  }

  function scheduleRefresh() {
    if (closed) return
    clearTimeout(timeout)
    timeout = setTimeout(() => {
      refresh = refresh.then(refreshModels).catch(report)
    }, 50)
  }

  const close = async () => {
    closed = true
    clearTimeout(timeout)
    // Let an admitted refresh finish without clearing its directory invalidation state.
    await refresh
    for (const watcher of source?.watchers ?? []) watcher.close()
    resetTarget()
  }

  const initial = refreshModels()
  refresh = initial.catch(() => {})
  try {
    await initial
    return close
  } catch (error) {
    await close()
    throw error
  }
}
