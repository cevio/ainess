import type { Context } from '@deepseek-ai/cordis'
import { loadModelDirectory, type ModelLoaderOptions } from './directory.js'
import { registerDefinition, type ModelRegistration } from './registry.js'

export type { ModelLoaderOptions } from './directory.js'

export const modelDirectory = {
  name: 'model-directory',
  inject: ['models'],
  async apply(ctx: Context, options: ModelLoaderOptions): Promise<void> {
    await loadModels(ctx, options)
  },
}

export function loadModels(
  ctx: Context,
  options: ModelLoaderOptions,
): Promise<readonly ModelRegistration<string>[]> {
  return loadModelDirectory(ctx, options, (definition) => ctx.models[registerDefinition](definition))
}
