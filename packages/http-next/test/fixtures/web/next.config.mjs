/** @type {import('next').NextConfig} */
const config = {
  distDir: 'dist',
  devIndicators: false,
  experimental: { turbopackFileSystemCacheForDev: false },
}

if (process.env.AINESS_TEST_NEXT_BASE_PATH) config.basePath = process.env.AINESS_TEST_NEXT_BASE_PATH
if (process.env.AINESS_TEST_NEXT_ASSET_PREFIX) config.assetPrefix = process.env.AINESS_TEST_NEXT_ASSET_PREFIX
const upstream = process.env.AINESS_TEST_NEXT_WEBSOCKET_UPSTREAM
if (upstream) config.rewrites = async () => [{ source: '/proxy-echo', destination: upstream + '/echo' }]

export default config
