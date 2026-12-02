declare module 'ainess-rsc-next-fixture' {
  export function prepareFragments(): { id: string; ready: Promise<import('@ainess/rsc-next').RscNextFragment> }[]
}
