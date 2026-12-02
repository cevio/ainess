export const anchorPrefix = 'ainess-rsc-anchor:'
export const tailPrefix = 'ainess-rsc-script:'

const keyFormat = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}:\d+$/

export function readMarker(data: string, prefix: string): string | undefined {
  if (!data.startsWith(prefix)) return undefined
  const key = data.slice(prefix.length)
  return keyFormat.test(key) ? key : undefined
}
