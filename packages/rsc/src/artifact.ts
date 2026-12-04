import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isAbortFromSignal } from '@ainess/runtime/abort'
import { parseRscManifest, RSC_MANIFEST } from './manifest.js'
import type { RscArtifactFile, RscManifest } from './manifest.js'

export interface VerifiedRscArtifact {
  readonly root: string
  readonly manifest: RscManifest
}

const verifiedArtifacts = new WeakSet<VerifiedRscArtifact>()

/** Checks whether this module instance opened the immutable artifact. */
export function isVerifiedRscArtifact(value: unknown): value is VerifiedRscArtifact {
  return verifiedArtifacts.has(value as VerifiedRscArtifact)
}

export function assertVerifiedRscArtifact(artifact: VerifiedRscArtifact): void {
  if (!isVerifiedRscArtifact(artifact)) throw new TypeError('Expected an artifact from openRscArtifact()')
}

export async function readRscArtifactFile(
  root: string, path: string, { signal, sizeLimit }: { signal?: AbortSignal; sizeLimit?: number } = {},
): Promise<Pick<RscArtifactFile, 'size' | 'sha256'>> {
  signal?.throwIfAborted()
  const hash = createHash('sha256')
  let size = 0
  for await (const bytes of createReadStream(join(root, path), { signal })) {
    size += bytes.length
    if (sizeLimit !== undefined && size > sizeLimit) throw new Error(`RSC artifact size mismatch: ${path}`)
    hash.update(bytes)
  }
  return { size, sha256: hash.digest('hex') }
}

export function walkRscArtifactFiles(root: string, signal?: AbortSignal): AsyncIterable<string> {
  async function* visit(prefix: string): AsyncGenerator<string> {
    signal?.throwIfAborted()
    const entries = await readdir(join(root, prefix), { withFileTypes: true })
    for (const entry of entries) {
      signal?.throwIfAborted()
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) yield* visit(path)
      else if (entry.isFile()) yield path
      else throw new Error(`RSC artifact path is not a regular file: ${path}`)
    }
  }
  return visit('')
}

async function verifyFiles(directory: string, manifest: RscManifest, signal?: AbortSignal): Promise<void> {
  const remaining = new Map(manifest.files.map((file) => [file.path, file]))
  for await (const path of walkRscArtifactFiles(directory, signal)) {
    if (path === RSC_MANIFEST) continue
    const file = remaining.get(path)
    if (!file) throw new Error(`RSC artifact contains an undeclared file: ${path}`)
    const { size, sha256 } = await readRscArtifactFile(directory, path, { signal, sizeLimit: file.size })
    if (size !== file.size) throw new Error(`RSC artifact size mismatch: ${path}`)
    if (sha256 !== file.sha256) throw new Error(`RSC artifact SHA-256 mismatch: ${path}`)
    remaining.delete(path)
  }
  if (remaining.size) throw new Error(`RSC artifact is missing a declared file: ${remaining.keys().next().value}`)
}

export async function openRscArtifact(
  directory: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<VerifiedRscArtifact> {
  signal?.throwIfAborted()
  try {
    const absoluteDirectory = resolve(directory)
    if (!(await lstat(absoluteDirectory)).isDirectory()) throw new Error('RSC artifact root must be a directory')
    const root = await realpath(absoluteDirectory)
    const file = join(root, RSC_MANIFEST)
    if (!(await lstat(file)).isFile()) throw new Error(`RSC artifact manifest must be a regular file: ${file}`)
    const manifest = parseRscManifest(JSON.parse(await readFile(file, { encoding: 'utf8', signal })))
    await verifyFiles(root, manifest, signal)
    signal?.throwIfAborted()
    const artifact = Object.freeze({ root, manifest })
    verifiedArtifacts.add(artifact)
    return artifact
  } catch (error) {
    if (isAbortFromSignal(error, signal)) throw signal?.reason
    throw error
  }
}

export async function verifyRscArtifact(directory: string, options?: { signal?: AbortSignal }): Promise<RscManifest> {
  return (await openRscArtifact(directory, options)).manifest
}
