import { addAbortListener } from 'node:events'
import { watch, type BigIntStats, type FSWatcher } from 'node:fs'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseConfigDocument, parseConfigNamespace, type ConfigDocument } from '@ainess/config-center-shared'
import { parseDocument } from 'yaml'

const suffix = '.config.yaml'
const fileLimit = 1024 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true })

interface FileOptions {
  directory: string
  debounceMs: number
  rescanIntervalMs: number
  signal?: AbortSignal
  onError?: (error: Error) => void
}

function namespaceOf(name: string): string | undefined {
  if (!name.endsWith(suffix)) return undefined
  try {
    return parseConfigNamespace(name.slice(0, -suffix.length))
  } catch {
    return undefined
  }
}

function missing(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function fileStat(path: string): Promise<BigIntStats | undefined> {
  try {
    return await stat(path, { bigint: true })
  } catch (error) {
    if (!missing(error)) throw error
  }
}

function identity(info: BigIntStats): string {
  return [info.dev, info.ino].join(':')
}

function stamp(info: BigIntStats): string {
  return [identity(info), info.size, info.mtimeNs, info.ctimeNs].join(':')
}

export class ConfigFiles {
  readonly #abort = new AbortController()
  readonly #stamps = new Map<string, { namespace: string, fingerprint: string }>()
  #watcher: FSWatcher | undefined
  #watchIdentity: string | undefined
  #dirty = new Map<string, string>()
  #rescan = true
  #debounce: ReturnType<typeof setTimeout> | undefined
  #interval: ReturnType<typeof setInterval> | undefined
  #reading: Promise<void> | undefined

  private constructor(
    private readonly options: FileOptions,
    private readonly commit: (namespace: string, document: ConfigDocument | undefined) => void,
  ) {}

  static async open(
    options: FileOptions,
    commit: (namespace: string, document: ConfigDocument | undefined) => void,
  ): Promise<ConfigFiles> {
    const { directory, signal, rescanIntervalMs } = options
    signal?.throwIfAborted()
    const files = new ConfigFiles(options, commit)
    const cancelled = signal && addAbortListener(signal, () => files.#abort.abort(signal.reason))
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      files.#abort.signal.throwIfAborted()
      await files.refresh()
      files.#abort.signal.throwIfAborted()
      files.#interval = setInterval(() => {
        files.#rescan = true
        files.refreshInBackground()
      }, rescanIntervalMs).unref()
      return files
    } catch (error) {
      await files.close()
      throw error
    } finally {
      cancelled?.[Symbol.dispose]()
    }
  }

  async close(): Promise<void> {
    this.#abort.abort()
    clearTimeout(this.#debounce)
    clearInterval(this.#interval)
    this.#watcher?.close()
    await this.#reading?.catch(() => {})
  }

  private report(error: Error): void {
    if (this.#abort.signal.aborted || !this.options.onError) return
    try {
      void Promise.resolve(this.options.onError(error)).catch(() => {})
    } catch {
      // A diagnostic observer cannot interrupt loading or reconciliation.
    }
  }

  private schedule(file?: readonly [name: string, namespace: string], rescan = false): void {
    if (this.#abort.signal.aborted) return
    if (file) this.#dirty.set(...file)
    if (rescan || !file) this.#rescan = true
    if (this.#debounce) return
    this.#debounce = setTimeout(() => {
      this.#debounce = undefined
      this.refreshInBackground()
    }, this.options.debounceMs).unref()
  }

  private refreshInBackground(): void {
    void this.refresh().catch((cause: unknown) => {
      this.report(new Error('Could not reconcile the configuration directory', { cause }))
    })
  }

  private refresh(): Promise<void> {
    return this.#reading ??= this.readPending().finally(() => { this.#reading = undefined })
  }

  private async readPending(): Promise<void> {
    while (!this.#abort.signal.aborted && (this.#rescan || this.#dirty.size > 0)) {
      const rescan = this.#rescan
      const dirty = this.#dirty
      this.#rescan = false
      this.#dirty = new Map()
      await this.readDirectory(rescan, dirty)
      if (this.#debounce) return
    }
  }

  private attachWatcher(directoryId: string): void {
    if (this.#watcher && this.#watchIdentity === directoryId) return
    this.#watcher?.close()
    this.#watcher = undefined
    this.#watchIdentity = directoryId
    try {
      const watcher = watch(this.options.directory, { persistent: false }, (event, filename) => {
        if (filename === null) this.schedule()
        else {
          const namespace = namespaceOf(filename)
          if (namespace !== undefined) this.schedule([filename, namespace], event === 'rename')
        }
      })
      this.#watcher = watcher
      watcher.on('error', (cause) => {
        if (this.#watcher !== watcher) return
        watcher.close()
        this.report(new Error('Configuration directory watcher failed', { cause }))
      })
      watcher.on('close', () => {
        if (this.#watcher === watcher) this.#watcher = undefined
      })
    } catch (cause) {
      this.report(new Error('Could not watch the configuration directory', { cause }))
    }
  }

  private async readDirectory(rescan: boolean, dirty: ReadonlyMap<string, string>): Promise<void> {
    const directory = await stat(this.options.directory, { bigint: true })
    if (!directory.isDirectory()) throw new TypeError('Configuration path must be a directory')
    if (this.#abort.signal.aborted) return
    const directoryId = identity(directory)
    const replaced = this.#watchIdentity !== directoryId
    this.attachWatcher(directoryId)
    const listed = rescan || replaced ? new Set(await readdir(this.options.directory)) : undefined
    const names = listed ? this.listedNamespaces(listed, dirty) : dirty
    const candidates = new Map<string, string>()
    await this.readNames(names, listed, dirty, (name, namespace) => { candidates.set(name, namespace) })
    if (!candidates.size || this.#abort.signal.aborted) return
    if (!listed) {
      this.schedule()
      return
    }

    await delay(this.options.debounceMs, undefined, { signal: this.#abort.signal })
    const current = await stat(this.options.directory, { bigint: true })
    if (identity(current) !== directoryId) {
      this.schedule()
      return
    }
    const confirmed = new Set(await readdir(this.options.directory))
    await this.readNames(candidates, confirmed, dirty, (name, namespace) => {
      this.commit(namespace, undefined)
      this.#stamps.delete(name)
    })
  }

  private listedNamespaces(listed: ReadonlySet<string>, dirty: ReadonlyMap<string, string>): Map<string, string> {
    const names = new Map<string, string>()
    for (const name of listed) {
      const namespace = dirty.get(name) ?? this.#stamps.get(name)?.namespace ?? namespaceOf(name)
      if (namespace !== undefined) names.set(name, namespace)
    }
    for (const [name, { namespace }] of this.#stamps) names.set(name, namespace)
    for (const [name, namespace] of dirty) names.set(name, namespace)
    return names
  }

  private async readNames(
    names: ReadonlyMap<string, string>,
    listed: ReadonlySet<string> | undefined,
    dirty: ReadonlyMap<string, string>,
    onMissing: (name: string, namespace: string) => void,
  ): Promise<void> {
    for (const [name, namespace] of names) {
      if (this.#abort.signal.aborted) return
      try {
        const path = join(this.options.directory, name)
        // Directory entries preserve exact spelling even when stat() folds case.
        const info = listed?.has(name) === false ? undefined : await fileStat(path)
        if (this.#abort.signal.aborted) return
        if (info) await this.readFile(path, name, namespace, info, dirty.has(name))
        else if (this.#stamps.has(name)) onMissing(name, namespace)
      } catch (cause) {
        if (missing(cause)) this.schedule([name, namespace])
        else this.report(new Error('Could not load configuration ' + namespace, { cause }))
      }
    }
  }

  private async readFile(
    path: string, name: string, namespace: string, info: BigIntStats, force: boolean,
  ): Promise<void> {
    const { signal } = this.#abort
    const fingerprint = stamp(info)
    if (!force && this.#stamps.get(name)?.fingerprint === fingerprint) return
    if (!info.isFile() || info.size > BigInt(fileLimit)) {
      this.#stamps.set(name, { namespace, fingerprint })
      throw new TypeError('A configuration file must be a regular file within 1 MiB')
    }
    const bytes = await readFile(path, { signal })
    const current = await fileStat(path)
    if (!current || stamp(current) !== fingerprint) {
      this.schedule([name, namespace])
      return
    }
    signal.throwIfAborted()
    const observed = { namespace, fingerprint }
    let document: ConfigDocument
    try {
      if (bytes.length > fileLimit) throw new TypeError('Configuration file exceeds 1 MiB')
      const parsed = parseDocument(utf8.decode(bytes), { stringKeys: true, prettyErrors: false })
      if (parsed.errors.length || parsed.warnings.length) throw parsed.errors[0] ?? parsed.warnings[0]
      document = parseConfigDocument(parsed.toJS())
    } catch (error) {
      this.#stamps.set(name, observed)
      throw error
    }
    this.commit(namespace, document)
    this.#stamps.set(name, observed)
  }
}
