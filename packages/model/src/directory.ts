import { importModules } from '@ainess/loader'
import type { Context } from '@deepseek-ai/cordis'
import { readModelConfig } from './config.js'
import { isModelDefinition, type ModelDefinition, type ModelMethods } from './definition.js'
import { scanModelFiles, type ModelFilesOptions } from './files.js'
import { scanRuntimeModels } from './manifest.js'
import type { ModelRegistration } from './registry.js'

export type ModelLoaderOptions = ModelFilesOptions | { config: string | URL }

export async function loadModelDirectory(
  ctx: Context,
  options: ModelLoaderOptions,
  register: (definition: ModelDefinition<string, ModelMethods>) => ModelRegistration<string>,
): Promise<readonly ModelRegistration<string>[]> {
  const loading = new AbortController()
  const { signal } = loading
  const epochs = new Map([[ctx.fiber, ctx.fiber['_runner'].epoch]])
  for (let fiber = ctx.fiber.parent.fiber; !epochs.has(fiber); fiber = fiber.parent.fiber) {
    epochs.set(fiber, fiber['_runner'].epoch)
  }
  const owners = [...epochs]
  // Cordis can defer teardown until a superseded activation yields.
  const isCancelled = () => signal.aborted
    || owners.some(([fiber, epoch]) => fiber.uid === null || fiber['_runner'].epoch !== epoch)
  const stopPreparing = ctx.effect(function* () {
    yield () => loading.abort()
    yield ctx.on('internal/plugin', (fiber) => {
      if (fiber.uid === null && epochs.has(fiber)) loading.abort()
    })
    yield ctx.on('internal/service', (name) => {
      if ((name === 'models' || Object.hasOwn(ctx.fiber.inject, name)) && ctx.get(name) === undefined) {
        loading.abort()
      }
    })
  }, 'loadModels.prepare()')
  const registrations: ModelRegistration<string>[] = []
  let committed = false

  try {
    const files = 'config' in options
      ? await scanRuntimeModels((await readModelConfig(options.config)).loader)
      : await scanModelFiles(options)
    const decode = (value: unknown) => {
      if (!isModelDefinition(value)) throw new TypeError('The default export must be a result of defineModel()')
      return value
    }
    const definitions = []
    for (const file of files) {
      if (isCancelled()) return []
      const [definition] = await importModules([file], decode, signal)
      definitions.push(definition)
    }
    if (isCancelled()) return []

    const sources = new Map<string, string>()
    for (const { file, value: definition } of definitions) {
      const previous = sources.get(definition.name)
      if (previous !== undefined) {
        throw new Error(`Duplicate Model "${definition.name}" in ${previous} and ${file.relativePath}`)
      }
      sources.set(definition.name, file.relativePath)
    }

    for (const { file, value: definition } of definitions) {
      if (isCancelled()) break
      try {
        const registration = register(definition)
        registrations.push(registration)
        await registration.fiber.await()
      } catch (cause) {
        const detail = cause instanceof Error ? `: ${cause.message}` : ''
        throw new Error(`Failed to register Model from ${file.relativePath}${detail}`, { cause })
      }
    }
    if (isCancelled()) return []
    committed = true
    return registrations
  } catch (error) {
    if (!isCancelled()) throw error
    return []
  } finally {
    if (!committed && registrations.length) {
      await Promise.allSettled(registrations.map(({ fiber }) => fiber.dispose()))
    }
    await stopPreparing()
  }
}
