import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { resolveModuleDirectory } from '@ainess/loader'

const lockMarker = '.ainess-model-lock-'
const lockIdLength = 16
const temporaryMarker = '.ainess-model-tmp-'
const stageMarker = '.ainess-model-stage-'

export interface GeneratedFileWriteOptions {
  readonly beforeCommit?: () => Promise<void>
  readonly stageInParent?: boolean
}

export async function resolveGeneratedFile(filename: string): Promise<string> {
  const directory = dirname(filename)
  await mkdir(directory, { recursive: true })
  return join(await resolveModuleDirectory(directory), basename(filename))
}

export function generatedFileLockPath(directory: string, { dev, ino }: Pick<BigIntStats, 'dev' | 'ino'>): string {
  const id = createHash('sha256').update(`${dev}:${ino}`).digest('hex').slice(0, lockIdLength)
  return join(directory, lockMarker + id)
}

export function isGeneratedFileLockOrTemporary(filename: string, path: string): boolean {
  const directory = dirname(filename)
  const [name] = relative(directory, path).split(sep, 1)
  if (name.startsWith(lockMarker)) {
    const id = name.slice(lockMarker.length)
    return id.length === lockIdLength && /^[a-f0-9]+$/.test(id)
  }
  if (name.startsWith(temporaryMarker)) return /^[a-f0-9-]{36}\.tmp$/.test(name.slice(temporaryMarker.length))
  const [stage] = relative(dirname(directory), path).split(sep, 1)
  return stage.startsWith(stageMarker) && /^[a-zA-Z0-9]{6}$/.test(stage.slice(stageMarker.length))
}

export async function readGeneratedFile(filename: string): Promise<string | undefined> {
  return readFile(filename, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

function createParentStage(filename: string): Promise<string | undefined> {
  const parent = dirname(dirname(filename))
  return mkdtemp(join(parent, stageMarker)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EACCES' && error.code !== 'EPERM' && error.code !== 'EROFS') throw error
    return undefined
  })
}

async function replaceGeneratedFile(
  filename: string, content: string, beforeCommit?: () => Promise<void>, stage?: string,
): Promise<boolean> {
  const temporary = stage ? join(stage, 'contents.tmp') : join(dirname(filename), `${temporaryMarker}${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, content, { flag: 'wx' })
    await beforeCommit?.()
    try {
      await rename(temporary, filename)
    } catch (error) {
      if (!stage || (error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      return false
    }
    return true
  } finally {
    await rm(stage ?? temporary, { recursive: stage !== undefined, force: true })
  }
}

export async function writeGeneratedFile(
  filename: string, content: string, header: string, { beforeCommit, stageInParent }: GeneratedFileWriteOptions = {},
): Promise<void> {
  const previous = await readGeneratedFile(filename)
  if (previous === content) return beforeCommit?.()
  if (previous !== undefined && !previous.startsWith(header)) {
    throw new Error(`Refusing to overwrite ${filename}: it is not a generated Model file`)
  }

  // A selected output directory can move during a production build. Keep staging in its parent if possible.
  const stage = stageInParent ? await createParentStage(filename) : undefined
  if (stage && await replaceGeneratedFile(filename, content, beforeCommit, stage)) return
  if (stageInParent) await beforeCommit?.()
  await replaceGeneratedFile(filename, content, beforeCommit)
}
