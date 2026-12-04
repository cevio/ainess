import { readFile } from 'node:fs/promises'

/** @param {string} path */
export async function readOptionalFile(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((/** @type {NodeJS.ErrnoException} */ (error)).code !== 'ENOENT') throw error
  }
}
