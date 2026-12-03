import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** @returns {import('next').NextConfig} */
export default function config() {
  const distDir = process.env.AINESS_NEXT_DIST_DIR
  return {
    ...(distDir && { distDir }),
    turbopack: { root: fileURLToPath(new URL('./', import.meta.url)) },
    typescript: { tsconfigPath: distDir ? join(dirname(distDir), 'tsconfig.next.json') : 'tsconfig.next.json' },
  }
}
