import { setTimeout as delay } from 'node:timers/promises'
import semver from 'semver'

export const nodeEngine = '^22.13.0 || >=24.11.0'
export const packageManager = 'pnpm@12.23.0'

interface PublishedVersion {
  readonly version: string
  readonly dependencies?: Record<string, string>
  readonly peerDependencies?: Record<string, string>
  readonly engines?: { readonly node?: string }
}

const sharedAiness = ['@ainess/rsc', '@ainess/framework', '@ainess/http', '@ainess/micro', '@ainess/rpc']
const reactFamily = ['react', 'react-dom', 'react-server-dom-webpack']
const reactTypes = ['@types/react-dom', '@types/react']

function registryUrl(registry: string): URL {
  const url = new URL(registry)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('Use an HTTP npm registry URL')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

async function request<T>(registry: URL, name: string, spec?: string): Promise<T> {
  const address = encodeURIComponent(name) + (spec ? '/' + encodeURIComponent(spec) : '')
  try {
    const fetchMetadata = () => fetch(new URL(address, registry), {
      headers: { Accept: spec ? 'application/json' : 'application/vnd.npm.install-v1+json' },
      signal: AbortSignal.timeout(15_000),
    })
    let response = await fetchMetadata().catch(() => undefined)
    if (!response || response.status === 408 || response.status === 429 || response.status >= 500) {
      await response?.body?.cancel().catch(() => {})
      await delay(250)
      response = await fetchMetadata()
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error('HTTP ' + response.status)
    }
    return await response.json() as T
  } catch (cause) {
    throw new Error(`Could not read ${name}${spec ? '@' + spec : ''} from the npm registry`, { cause })
  }
}

async function readVersion(registry: URL, name: string, spec: string): Promise<PublishedVersion> {
  const entry = await request<PublishedVersion>(registry, name, spec)
  if (!semver.valid(entry.version)) throw new Error(`npm returned an invalid version for ${name}@${spec}`)
  return entry
}

function supportsNode(entry: PublishedVersion): boolean {
  return !entry.engines?.node || semver.subset(nodeEngine, entry.engines.node)
}

function constraints(name: string, resolved: ReadonlyMap<string, PublishedVersion>): string[] {
  return [...resolved].flatMap(([owner, entry]) => {
    const direct = owner.startsWith('@ainess/') && name.startsWith('@ainess/') ? entry.dependencies?.[name] : undefined
    return [entry.peerDependencies?.[name], direct].filter((range): range is string => range !== undefined)
  })
}

async function* compatibleVersions(
  registry: URL, name: string, latest: PublishedVersion, ranges: readonly string[],
): AsyncGenerator<PublishedVersion> {
  const matches = (version: string) => ranges.every(range => semver.satisfies(version, range))
  if (matches(latest.version) && supportsNode(latest)) yield latest
  const exact = ranges.find(range => semver.valid(range))
  if (exact) {
    if (!semver.eq(exact, latest.version) && matches(exact)) {
      const entry = await readVersion(registry, name, exact)
      if (supportsNode(entry)) yield entry
    }
    return
  }
  const metadata = await request<{ versions: Record<string, PublishedVersion> }>(registry, name)
  const candidates = Object.keys(metadata.versions).filter(version =>
    semver.valid(version) && !semver.prerelease(version) && semver.lt(version, latest.version)
    && matches(version) && supportsNode(metadata.versions[version]))
  for (const version of semver.rsort(candidates)) {
    const entry = await readVersion(registry, name, version)
    if (supportsNode(entry)) yield entry
  }
}

async function firstCompatibleVersion(
  registry: URL, name: string, latest: PublishedVersion, ranges: readonly string[],
): Promise<PublishedVersion | undefined> {
  for await (const candidate of compatibleVersions(registry, name, latest, ranges)) return candidate
}

function noCompatibleVersion(name: string, ranges: readonly string[]): Error {
  const needed = ranges.length ? ' (' + ranges.join(', ') + ')' : ''
  return new Error(`No compatible ${name} for Node.js ${nodeEngine}${needed}`)
}

export async function resolveVersions(
  names: readonly string[],
  registry = process.env.npm_config_registry ?? process.env.NPM_CONFIG_REGISTRY ?? 'https://registry.npmjs.org/',
): Promise<ReadonlyMap<string, string>> {
  const url = registryUrl(registry)
  const latest = new Map(await Promise.all([...new Set(names)].map(async name =>
    [name, await readVersion(url, name, 'latest')] as const)))
  const resolved = new Map<string, PublishedVersion>()
  const select = async (name: string, ranges: readonly string[] = constraints(name, resolved)) => {
    const entry = latest.get(name)
    if (!entry) return
    const candidate = await firstCompatibleVersion(url, name, entry, ranges)
    if (!candidate) throw noCompatibleVersion(name, ranges)
    resolved.set(name, candidate)
  }

  // Resolve adapters before their shared providers so their published peers can guide selection.
  for (const name of latest.keys()) {
    if (name.startsWith('@ainess/') && !sharedAiness.includes(name)) await select(name)
  }
  for (const name of sharedAiness) await select(name)

  const react = reactFamily.filter(name => latest.has(name))
  const reactRanges = (providers: ReadonlyMap<string, PublishedVersion>) =>
    react.flatMap(name => [...constraints(name, providers), '<=' + latest.get(name)!.version])
  const next = latest.get('next')
  const reactLatest = latest.get('react')
  if (next && reactLatest) {
    const ranges = constraints('next', resolved)
    let reactConflict: string[] | undefined
    for await (const candidate of compatibleVersions(url, 'next', next, ranges)) {
      const requirements = reactRanges(new Map(resolved).set('next', candidate))
      const runtime = await firstCompatibleVersion(url, 'react', reactLatest, requirements)
      if (runtime) {
        resolved.set('next', candidate)
        resolved.set('react', runtime)
        break
      }
      reactConflict = requirements
    }
    if (reactConflict && !resolved.has('react')) throw noCompatibleVersion('react', reactConflict)
    if (!resolved.has('next')) throw noCompatibleVersion('next', ranges)
  }
  if (react.length) {
    if (!resolved.has('react')) await select('react', reactRanges(resolved))
    const version = resolved.get('react')!.version
    for (const name of react.slice(1)) await select(name, [version])
    const typeRange = '^' + semver.major(version) + '.0.0'
    for (const name of reactTypes) await select(name, [typeRange, ...constraints(name, resolved)])
  }
  for (const name of latest.keys()) {
    if (!resolved.has(name)) await select(name)
  }
  for (const [name, entry] of resolved) {
    const incompatible = constraints(name, resolved).find(range => !semver.satisfies(entry.version, range))
    if (incompatible) {
      throw new Error(`${name}@${entry.version} does not satisfy a selected package's requirement ${incompatible}`)
    }
  }
  return new Map([...resolved].map(([name, entry]) => [name, entry.version]))
}
