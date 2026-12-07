import { mkdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { prepareModulePaths, resolveModuleFiles } from '@ainess/loader'
import type { ModelDirectoryConfig } from './config.js'
import {
  findDirectory, resolveExistingPath, sameDirectory, scanModelFiles, selectDirectory, toJavaScriptPath,
  type DirectorySelection,
} from './files.js'
import { readGeneratedFile, writeGeneratedFile } from './generated-file.js'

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
    let artifact = emitted
    if (!extensions.includes(extname(emitted))) {
      if (emitted === path || !extensions.includes(extname(path))) {
        throw new Error(`No configured runtime extension for Model source ${path}`)
      }
      artifact = path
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

  const openDirectory = async () => {
    await mkdir(directory, { recursive: true })
    return selectDirectory(directory)
  }
  const moved = new Error(`Model runtime directory ${directory} changed during manifest publication`)
  const publish = (target: DirectorySelection) => writeGeneratedFile(join(target.path, name), content, header, {
    stageInParent: true,
    async beforeCommit() {
      await beforeCommit?.()
      if (!sameDirectory(await findDirectory(target.path), target)) throw moved
    },
  })
  const selected = await openDirectory()
  const published = await publish(selected).then(() => true, error => {
    if (error !== moved) throw error
    return false
  })
  // A development release link may have moved or its target directory may have been replaced.
  const current = await findDirectory(directory) ?? await openDirectory()
  if (!published || !sameDirectory(current, selected)) await publish(current)
}

async function readModelManifest(directory: string, mode: ManifestMode): Promise<readonly string[] | undefined> {
  const filename = join(directory, manifestFiles[mode])
  const content = await readGeneratedFile(filename)
  if (content === undefined) return undefined
  try {
    const value = JSON.parse(content) as { generatedBy: unknown; files: unknown }
    if (value?.generatedBy !== generator) {
      throw new TypeError('Expected a generated Model manifest')
    }
    return prepareModulePaths(value.files, { unique: true })
  } catch (cause) {
    throw new Error(`Invalid Model manifest ${filename}`, { cause })
  }
}

export async function scanConfiguredModels(options: RuntimeDirectory, mode: ManifestMode) {
  const directory = await resolveExistingPath(options.directory) ?? options.directory
  const runtime = { ...options, directory }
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
