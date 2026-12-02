export const rscFunctionReferenceHeader = 'x-ainess-rsc-function'
export const rscFlightMediaType = 'text/x-component'

export function mediaType(value: string): string {
  return value.split(';', 1)[0].trim().toLowerCase()
}
