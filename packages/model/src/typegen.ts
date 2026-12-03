import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import lockfile from 'proper-lockfile'
import { readModelConfig, type ModelDirectoryConfig } from './config.js'
import { writeModelDeclaration } from './declaration.js'
import { scanModelFiles } from './files.js'
import { generatedFileLockPath, readGeneratedFile, resolveGeneratedFile } from './generated-file.js'
import {
  resolveRuntimeDirectory, runtimeModelPaths, scanRuntimeModels, writeModelManifest, type ManifestMode,
} from './manifest.js'
import { watchModelDirectory } from './watch.js'

async function withDeclarationLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const release = await lockfile.lock(file, {
    realpath: false,
    lockfilePath: generatedFileLockPath(file),
    retries: { retries: 25, minTimeout: 25, maxTimeout: 500 },
  })
  try {
    return await work()
  } finally {
    await release()
  }
}

async function prepareConfiguredModels(config: ModelDirectoryConfig, mode: ManifestMode, watchedFile?: string) {
  if (!(await stat(config.sourceRoot)).isDirectory()) {
    throw new Error(`Model source root is not a directory: ${config.sourceRoot}`)
  }
  const file = watchedFile ?? await resolveGeneratedFile(config.typegen.output)
  return withDeclarationLock(file, async () => {
    const files = await scanModelFiles(config.typegen)
    const paths = runtimeModelPaths(files.map(file => file.relativePath), config.loader)
    const declaration = await writeModelDeclaration(file, dirname(config.typegen.output), files, paths)
    if (mode === 'development') await writeModelManifest(config.loader.directory, mode, paths)
    return { paths, declaration }
  })
}

export async function prepareModelBuild(location: string | URL): Promise<() => Promise<void>> {
  const config = await readModelConfig(location)
  const { output } = config.typegen
  const { paths, declaration } = await prepareConfiguredModels(config, 'production')
  return async () => {
    const file = await resolveGeneratedFile(output)
    await withDeclarationLock(file, async () => {
      const runtime = await resolveRuntimeDirectory(config.loader)
      await scanRuntimeModels(runtime, paths)
      if (await readGeneratedFile(file) !== declaration) {
        throw new Error(`Model declaration ${output} changed after preparing the build`)
      }
      await writeModelManifest(runtime.directory, 'production', paths)
    })
  }
}

export async function watchModelTypes(
  location: string | URL,
  reportError: (error: unknown) => void = console.error,
): Promise<() => Promise<void>> {
  const config = await readModelConfig(location)
  return watchModelDirectory(config, async file => {
    await prepareConfiguredModels(config, 'development', file)
  }, reportError)
}
