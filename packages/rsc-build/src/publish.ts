import { lstat, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readRscArtifactFile, walkRscArtifactFiles } from '@ainess/rsc/artifact'
import { parseRscManifest, RSC_MANIFEST } from '@ainess/rsc/manifest'
import type {
  RscArtifactFile,
  RscArtifactTargets,
  RscManifest,
  RscRuntimeCompatibility,
} from '@ainess/rsc/manifest'
import { publishDirectory } from './publish-directory.js'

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

async function describeFiles(
  directory: string,
  publicFiles: readonly string[],
  signal?: AbortSignal,
): Promise<RscArtifactFile[]> {
  const unlistedPublicFiles = new Set(publicFiles)
  const files: RscArtifactFile[] = []
  for await (const path of walkRscArtifactFiles(directory, signal)) {
    if (path === RSC_MANIFEST) throw new Error(`RSC compilation output path is reserved: ${path}`)
    const metadata = await readRscArtifactFile(directory, path, { signal })
    files.push({ path, ...metadata, ...(unlistedPublicFiles.delete(path) ? { public: true } : {}) })
  }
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
  return publishDirectory(resolve(outputDir), async (staging) => {
    const { targets, publicFiles, styles, functions } = await compile(staging)
    signal?.throwIfAborted()
    if (!(await lstat(staging)).isDirectory()) throw new Error('RSC compilation staging must be a directory')
    const files = await describeFiles(staging, publicFiles, signal)
    const manifest = parseRscManifest({
      version: 1, moduleId, buildId, runtime, entries, targets, files, styles, functions,
    })
    await writeFile(join(staging, RSC_MANIFEST), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', signal })
    return manifest
  }, {
    signal,
    stagingPrefix: '.ainess-rsc-',
    prepareParent: parent => mkdir(parent, { recursive: true }),
    outputExists: path => new Error(`RSC build output already exists: ${path}`),
    cleanupFailed: (failure, cleanup) => new AggregateError([failure, cleanup], 'RSC build and staging cleanup failed'),
  })
}
