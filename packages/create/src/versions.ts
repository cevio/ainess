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

class RegistryStatusError extends Error {
  constructor(readonly status: number) {
    super('HTTP ' + status)
  }
}

function registryUrl(registry: string): URL {
  const url = new URL(registry)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('Use an HTTP npm registry URL')
  if (url.username || url.password) throw new TypeError('An npm registry URL with credentials is not supported')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

const transientRegistryErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
])

function transientRegistryFailure(error: unknown): boolean {
  if (error instanceof RegistryStatusError) {
    return error.status === 408 || error.status === 429 || error.status >= 500
  }
  if (error instanceof DOMException && error.name === 'TimeoutError') return true
  if (!(error instanceof TypeError)) return false
  const cause: unknown = error.cause
  return cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    && transientRegistryErrors.has(cause.code)
}

async function request<T>(registry: URL, name: string, spec?: string): Promise<T> {
  const address = encodeURIComponent(name) + (spec ? '/' + encodeURIComponent(spec) : '')
  const fetchMetadata = async (): Promise<T> => {
    const response = await fetch(new URL(address, registry), {
      headers: { Accept: spec ? 'application/json' : 'application/vnd.npm.install-v1+json' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new RegistryStatusError(response.status)
    }
    return response.json() as Promise<T>
  }
  try {
    return await fetchMetadata().catch(async (error: unknown) => {
      if (!transientRegistryFailure(error)) throw error
      await delay(250)
      return fetchMetadata()
    })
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

interface Requirement {
  readonly owner: string
  readonly range: string
}

interface Conflict {
  readonly packages: ReadonlySet<string>
  readonly error: Error
}

function requirements(
  name: string,
  resolved: ReadonlyMap<string, PublishedVersion>,
  reactRuntime: readonly string[],
): Requirement[] {
  const runtime = name === 'react' ? reactRuntime : [name]
  const result: Requirement[] = []
  for (const member of runtime) {
    for (const [owner, entry] of resolved) {
      const direct = owner.startsWith('@ainess/') && member.startsWith('@ainess/')
        ? entry.dependencies?.[member] : undefined
      for (const range of [entry.peerDependencies?.[member], direct]) {
        if (range !== undefined) result.push({ owner, range })
      }
    }
  }
  const react = resolved.get('react')
  if (react && name !== 'react' && reactFamily.includes(name)) result.push({ owner: 'react', range: react.version })
  if (react && reactTypes.includes(name)) result.push({ owner: 'react', range: '^' + semver.major(react.version) + '.0.0' })
  return result
}

type Releases = Record<string, PublishedVersion>

function registryMetadata(registry: URL) {
  const releases = new Map<string, Promise<Releases>>()
  const versions = new Map<string, Promise<PublishedVersion | undefined>>()
  return {
    releases(name: string): Promise<Releases> {
      const pending = releases.get(name) ?? request<{ versions: Releases }>(registry, name).then(data => data.versions)
      releases.set(name, pending)
      return pending
    },
    version(name: string, version: string): Promise<PublishedVersion | undefined> {
      const key = `${name}@${version}`
      const pending = versions.get(key) ?? readVersion(registry, name, version).catch(error => {
        if (error.cause instanceof RegistryStatusError && error.cause.status === 404) return undefined
        throw error
      })
      versions.set(key, pending)
      return pending
    },
  }
}

async function* compatibleVersions(
  metadata: ReturnType<typeof registryMetadata>, name: string, latest: PublishedVersion, ranges: readonly Requirement[],
): AsyncGenerator<PublishedVersion> {
  const matches = (version: string) => ranges.every(({ range }) => semver.satisfies(version, range))
  if (matches(latest.version) && supportsNode(latest)) yield latest
  const exact = ranges.find(({ range }) => semver.valid(range))?.range
  if (exact) {
    if (!semver.eq(exact, latest.version) && matches(exact)) {
      const entry = await metadata.version(name, exact)
      if (entry && (entry.version === exact || matches(entry.version)) && supportsNode(entry)) yield entry
    }
    return
  }
  const releases = await metadata.releases(name)
  const candidates = Object.keys(releases).filter(version =>
    semver.valid(version) && !semver.prerelease(version) && semver.lt(version, latest.version)
    && matches(version) && supportsNode(releases[version]))
  for (const version of semver.rsort(candidates)) {
    const entry = await metadata.version(name, version)
    if (entry && (entry.version === version || matches(entry.version)) && supportsNode(entry)) yield entry
  }
}

function noCompatibleVersion(name: string, ranges: readonly Requirement[]): Error {
  const needed = ranges.length ? ' (' + [...new Set(ranges.map(({ range }) => range))].join(', ') + ')' : ''
  return new Error(`No compatible ${name} for Node.js ${nodeEngine}${needed}`)
}

export async function resolveVersions(
  names: readonly string[],
  registry = process.env.npm_config_registry ?? process.env.NPM_CONFIG_REGISTRY ?? 'https://registry.npmjs.org/',
): Promise<ReadonlyMap<string, string>> {
  const url = registryUrl(registry)
  const latest = new Map(await Promise.all(names.map(async name =>
    [name, await readVersion(url, name, 'latest')] as const)))
  const resolved = new Map<string, PublishedVersion>()
  const metadata = registryMetadata(url)
  const adapters = [...latest.keys()].filter(name => name.startsWith('@ainess/') && !sharedAiness.includes(name))
  const order = [...new Set([...adapters, ...sharedAiness, 'next', ...reactFamily, ...reactTypes, ...latest.keys()])]
    .filter(name => latest.has(name))
  const reactRuntime = reactFamily.filter(member => latest.has(member))
  const reactCaps = reactRuntime.map(owner => ({ owner, range: '<=' + latest.get(owner)!.version }))

  function assignedConflict(owner: string, candidate: PublishedVersion): Conflict | undefined {
    const introduced = new Map([[owner, candidate]])
    for (const [name, { version }] of resolved) {
      const failed = requirements(name, introduced, reactRuntime).filter(({ range }) => !semver.satisfies(version, range))
      if (failed.length) return {
        packages: new Set([name, ...failed.map(({ owner }) => owner)]),
        error: noCompatibleVersion(name, failed),
      }
    }
  }

  async function select(index: number): Promise<Conflict | undefined> {
    const name = order[index]
    if (name === undefined) return
    const ranges = requirements(name, resolved, reactRuntime)
    if (name === '@ainess/framework') ranges.push({ owner: '@ainess/create', range: '>=1.2.0' })
    if (name === 'react') ranges.push(...reactCaps)
    const exact = ranges.find(({ range }) => semver.valid(range))
    const incompatible = exact && ranges.find(({ range }) => !semver.satisfies(exact.range, range))
    if (exact && incompatible) return {
      packages: new Set([name, exact.owner, incompatible.owner]),
      error: noCompatibleVersion(name, [exact, incompatible]),
    }
    const implicated = new Set([name, ...ranges.map(({ owner }) => owner)])
    let failure: Error | undefined
    for await (const candidate of compatibleVersions(metadata, name, latest.get(name)!, ranges)) {
      resolved.set(name, candidate)
      const conflict = assignedConflict(name, candidate) ?? await select(index + 1)
      if (!conflict) return
      resolved.delete(name)
      // Releases unrelated to the conflict cannot fix this branch.
      if (!conflict.packages.has(name)) return conflict
      for (const owner of conflict.packages) implicated.add(owner)
      failure ??= conflict.error
    }
    return { packages: implicated, error: failure ?? noCompatibleVersion(name, ranges) }
  }

  const conflict = await select(0)
  if (conflict) throw conflict.error
  return new Map([...resolved].map(([name, entry]) => [name, entry.version]))
}
