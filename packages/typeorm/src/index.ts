import type { Context } from '@deepseek-ai/cordis'
import { DataSource, type DataSourceOptions } from 'typeorm'
import type { PostgresDriver } from 'typeorm/driver/postgres/PostgresDriver.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly typeorm: DataSource
  }
}

export async function typeorm(ctx: Context, options: DataSourceOptions): Promise<void> {
  const dataSource = new DataSource(options)
  ctx.provide('typeorm', dataSource)

  await ctx.effect(async () => {
    try {
      await dataSource.initialize()
    } catch (error) {
      // PostgreSQL can install its pool before a schema probe fails inside driver.connect().
      const { driver, isInitialized } = dataSource
      if (options.type === 'postgres' && !isInitialized && (driver as PostgresDriver).master) {
        await driver.disconnect().catch(cleanupError => ctx.logger.error(cleanupError))
      }
      throw error
    }
    return () => dataSource.destroy()
  })
}
