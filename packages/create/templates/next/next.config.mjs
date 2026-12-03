import { fileURLToPath } from 'node:url'

/** @type {import('next').NextConfig} */
const config = {
  turbopack: { root: fileURLToPath(new URL('./', import.meta.url)) },
  typescript: { tsconfigPath: 'tsconfig.next.json' },
}

export default config
