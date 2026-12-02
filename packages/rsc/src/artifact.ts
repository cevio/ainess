import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseRscManifest, RSC_MANIFEST } from './manifest.js'
import type { RscArtifactFile, RscManifest } from './manifest.js'

async function verifyFile(path: string, file: RscArtifactFile, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const hash = createHash('sha256')
  let size = 0
  for await (const bytes of createReadStream(path, { signal })) {
    size += bytes.length
    if (size > file.size) throw new Error(`RSC artifact size mismatch: ${file.path}`)
    hash.update(bytes)
  }
  if (size !== file.size) throw new Error(`RSC artifact size mismatch: ${file.path}`)
  if (hash.digest('hex') !== file.sha256) throw new Error(`RSC artifact SHA-256 mismatch: ${file.path}`)
}

async function verifyFiles(directory: string, manifest: RscManifest, signal?: AbortSignal): Promise<void> {
  const remaining = new Map(manifest.files.map((file) => [file.path, file]))
  async function visit(prefix: string): Promise<void> {
    signal?.throwIfAborted()
    const entries = await readdir(join(directory, prefix), { withFileTypes: true })
    for (const entry of entries) {
      signal?.throwIfAborted()
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await visit(path)
        continue
      }
      if (!entry.isFile()) throw new Error(`RSC artifact path is not a regular file: ${path}`)
      if (path === RSC_MANIFEST) continue
      const file = remaining.get(path)
      if (!file) throw new Error(`RSC artifact contains an undeclared file: ${path}`)
      await verifyFile(join(directory, path), file, signal)
      remaining.delete(path)
    }
  }
  await visit('')
  if (remaining.size) throw new Error(`RSC artifact is missing a declared file: ${remaining.keys().next().value}`)
}

export async function verifyRscArtifact(
  directory: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<RscManifest> {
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
    return manifest
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  }
}
