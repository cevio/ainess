import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseRscManifest, RSC_MANIFEST } from '@ainess/rsc/manifest'
import type {
  RscArtifactFile,
  RscArtifactTargets,
  RscManifest,
  RscRuntimeCompatibility,
} from '@ainess/rsc/manifest'

interface PublishRscArtifactOptions {
  outputDir: string
  moduleId: string
  buildId: string
  runtime: RscRuntimeCompatibility
  entries: readonly string[]
  signal?: AbortSignal
}

interface CompilationOutput {
  targets: RscArtifactTargets
  publicFiles: readonly string[]
  styles?: readonly string[]
  functions?: readonly string[]
}

async function assertOutputAbsent(path: string): Promise<void> {
  try {
    await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  throw new Error(`RSC build output already exists: ${path}`)
}

async function describeFile(
  directory: string,
  path: string,
  publicFile: boolean,
  signal?: AbortSignal,
): Promise<RscArtifactFile> {
  signal?.throwIfAborted()
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(join(directory, path), { signal })) {
    hash.update(chunk)
    size += chunk.length
  }
  return { path, size, sha256: hash.digest('hex'), ...(publicFile ? { public: true } : {}) }
}

async function describeFiles(
  directory: string,
  publicFiles: readonly string[],
  signal?: AbortSignal,
): Promise<RscArtifactFile[]> {
  const unlistedPublicFiles = new Set(publicFiles)
  const files: RscArtifactFile[] = []
  async function visit(prefix: string): Promise<void> {
    signal?.throwIfAborted()
    const entries = await readdir(join(directory, prefix), { withFileTypes: true })
    for (const entry of entries) {
      signal?.throwIfAborted()
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) await visit(path)
      else {
        if (!entry.isFile()) throw new Error(`RSC compilation output is not a regular file: ${path}`)
        if (path === RSC_MANIFEST) throw new Error(`RSC compilation output path is reserved: ${path}`)
        files.push(await describeFile(directory, path, unlistedPublicFiles.delete(path), signal))
      }
    }
  }
  await visit('')
  if (unlistedPublicFiles.size) {
    throw new Error(`RSC compilation public file is missing: ${unlistedPublicFiles.values().next().value}`)
  }
  return files.sort((a, b) => {
    if (a.path === b.path) return 0
    return a.path < b.path ? -1 : 1
  })
}

export async function publishRscArtifact(
  { outputDir, moduleId, buildId, runtime, entries, signal }: PublishRscArtifactOptions,
  compile: (stagingDir: string) => Promise<CompilationOutput>,
): Promise<RscManifest> {
  signal?.throwIfAborted()
  const output = resolve(outputDir)
  const parent = dirname(output)
  await assertOutputAbsent(output)
  signal?.throwIfAborted()
  await mkdir(parent, { recursive: true })
  signal?.throwIfAborted()
  const staging = await mkdtemp(join(parent, '.ainess-rsc-'))
  try {
    signal?.throwIfAborted()
    const { targets, publicFiles, styles, functions } = await compile(staging)
    signal?.throwIfAborted()
    if (!(await lstat(staging)).isDirectory()) throw new Error('RSC compilation staging must be a directory')
    const files = await describeFiles(staging, publicFiles, signal)
    const manifest = parseRscManifest({
      version: 1, moduleId, buildId, runtime, entries, targets, files, styles, functions,
    })
    await writeFile(join(staging, RSC_MANIFEST), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', signal })
    await assertOutputAbsent(output)
    signal?.throwIfAborted()
    // Completed publications are nonempty, so concurrent renames cannot overwrite a successful build.
    await rename(staging, output)
    return manifest
  } catch (error) {
    const failure = signal?.aborted ? signal.reason : error
    try {
      await rm(staging, { recursive: true, force: true })
    } catch (cleanupError) {
      throw new AggregateError([failure, cleanupError], 'RSC build and staging cleanup failed')
    }
    throw failure
  }
}
