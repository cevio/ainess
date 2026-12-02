/** @type {import('next').NextConfig} */
const config = {
  assetPrefix: 'https://next-assets.test',
  serverExternalPackages: ['@ainess/rsc-next', 'ainess-rsc-next-fixture'],
  ...(process.env.AINESS_RSC_NEXT_FIXTURE_ROOT ? { turbopack: { root: process.env.AINESS_RSC_NEXT_FIXTURE_ROOT } } : {}),
}

export default config
