import { lstat, mkdtemp, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isAbortFromSignal } from '@ainess/runtime/abort'

export interface DirectoryPublicationOptions {
  readonly stagingPrefix: string
  readonly signal?: AbortSignal
  readonly prepareParent?: (parent: string) => Promise<unknown>
  readonly outputExists: (output: string) => Error
  readonly cleanupFailed: (failure: unknown, cleanupError: unknown) => Error
}

/** Publishes a complete, nonempty sibling staging directory. */
export async function publishDirectory<T>(
  output: string,
  prepare: (staging: string) => Promise<T>,
  { stagingPrefix, signal, prepareParent, outputExists, cleanupFailed }: DirectoryPublicationOptions,
): Promise<T> {
  async function assertOutputAbsent() {
    try {
      await lstat(output)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    throw outputExists(output)
  }

  signal?.throwIfAborted()
  const parent = dirname(output)
  await assertOutputAbsent()
  signal?.throwIfAborted()
  if (prepareParent) await prepareParent(parent)
  signal?.throwIfAborted()
  const staging = await mkdtemp(join(parent, stagingPrefix))
  try {
    signal?.throwIfAborted()
    const result = await prepare(staging)
    await assertOutputAbsent()
    signal?.throwIfAborted()
    // A completed nonempty publication cannot be overwritten by a competing directory rename.
    await rename(staging, output)
    return result
  } catch (error) {
    const failure = signal && isAbortFromSignal(error, signal) ? signal.reason : error
    try {
      await rm(staging, { recursive: true, force: true })
    } catch (cleanupError) {
      throw cleanupFailed(failure, cleanupError)
    }
    throw failure
  }
}
