import { extname, join } from 'node:path'
import { resolveModuleFiles } from '@ainess/loader'
import type { ModelDirectoryConfig } from './config.js'
import { resolveExistingPath, scanModelFiles, toJavaScriptPath } from './files.js'
import { readGeneratedFile, resolveGeneratedFile, writeGeneratedFile } from './generated-file.js'

type RuntimeDirectory = ModelDirectoryConfig['loader']
export type ManifestMode = 'production' | 'development'
const manifestFiles = {
  production: '.ainess-models.json',
  development: '.ainess-models.dev.json',
} satisfies Record<ManifestMode, string>
const generator = '@ainess/model'
const header = `{\n  "generatedBy": "${generator}",\n`

export function runtimeModelPaths(paths: readonly string[], { extensions }: RuntimeDirectory): readonly string[] {
  const sources = new Map<string, string>()
  for (const path of paths) {
    const emitted = toJavaScriptPath(path)
    const artifact = extensions.includes(extname(emitted)) ? emitted : path
    if (!extensions.includes(extname(artifact))) {
      throw new Error(`No configured runtime extension for Model source ${path}`)
    }
    const previous = sources.get(artifact)
    if (previous !== undefined) throw new Error(`Model sources ${previous} and ${path} both emit ${artifact}`)
    sources.set(artifact, path)
  }
  return [...sources.keys()].sort()
}

export async function writeModelManifest(
  directory: string, mode: ManifestMode, paths: readonly string[], beforeCommit?: () => Promise<void>,
): Promise<void> {
  const content = JSON.stringify({ generatedBy: generator, files: paths }, null, 2) + '\n'
  const name = manifestFiles[mode]
  const filename = join(directory, name)
  if (mode === 'production') return writeGeneratedFile(filename, content, header, { beforeCommit, stageInParent: true })
  const output = await resolveGeneratedFile(filename)
  await writeGeneratedFile(output, content, header, { beforeCommit })
  const active = await resolveExistingPath(directory)
  const current = active ? join(active, name) : await resolveGeneratedFile(filename)
  // A development release link may have moved during the write. Publish to its new target once.
  if (current !== output) await writeGeneratedFile(current, content, header, { beforeCommit })
}

async function readModelManifest(directory: string, mode: ManifestMode): Promise<readonly string[] | undefined> {
  const filename = join(directory, manifestFiles[mode])
  const content = await readGeneratedFile(filename)
  if (content === undefined) return undefined
  try {
    const value = JSON.parse(content) as { generatedBy: unknown; files: unknown }
    if (value?.generatedBy !== generator || !Array.isArray(value.files)
      || !value.files.every(path => typeof path === 'string')) {
      throw new TypeError('Expected a generated Model manifest')
    }
    return [...new Set<string>(value.files)]
  } catch (cause) {
    throw new Error(`Invalid Model manifest ${filename}`, { cause })
  }
}

export async function resolveRuntimeDirectory(options: RuntimeDirectory): Promise<RuntimeDirectory> {
  const directory = await resolveExistingPath(options.directory) ?? options.directory
  return { ...options, directory }
}

export async function scanConfiguredModels(options: RuntimeDirectory, mode: ManifestMode) {
  const runtime = await resolveRuntimeDirectory(options)
  const paths = await readModelManifest(runtime.directory, mode)
  return paths ? scanRuntimeModels(runtime, paths) : scanModelFiles(runtime)
}

export async function scanRuntimeModels(options: RuntimeDirectory, paths: readonly string[]) {
  if (!paths.length) return []
  const files = await resolveModuleFiles({ ...options, suffix: 'model' }, paths)
  const indexed = new Map(files.map(file => [file.relativePath, file]))
  return paths.map(path => {
    const file = indexed.get(path)
    if (!file) throw new Error(`Model artifact ${path} is missing from ${options.directory}`)
    return file
  })
}
