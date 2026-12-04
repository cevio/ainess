import { copyFile, cp, lstat, mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'

const sourceConfig = 'next.config.mjs'
const configDirectory = '.ainess-config'
const projectOutputs = new Set(['.git', '.next', 'dist', 'node_modules'])
const privateEntries = new Set([
  ...projectOutputs, configDirectory, sourceConfig, 'next-env.d.ts', 'tsconfig.next.json',
])

const config = (source, workspaceFromProject) => `import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import config from ${JSON.stringify(source)}

const projectRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const workspaceRoot = resolve(projectRoot, ${JSON.stringify(workspaceFromProject)})
const configRoot = fileURLToPath(new URL('./${configDirectory}/', import.meta.url))

function buildRoot(value) {
  // Keep a root derived from the config file relative to the original application's dependencies.
  if (!value) return value
  const location = relative(configRoot, resolve(value))
  if (isAbsolute(location) || location === '..' || location.startsWith('..' + sep)) return value
  return resolve(workspaceRoot, location)
}

export default async (...args) => {
  const options = typeof config === 'function' ? await config(...args) : config
  return {
    ...options,
    distDir: '.next',
    turbopack: { ...options.turbopack, root: buildRoot(options.turbopack?.root) },
    outputFileTracingRoot: buildRoot(options.outputFileTracingRoot),
    typescript: { ...options.typescript, tsconfigPath: 'tsconfig.next.json' },
  }
}
`

const appSources = ['src/app/**/*.ts', 'src/app/**/*.tsx']
const ancestor = '../../../../'

async function readWorkspaceFile(file) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function findWorkspace(root) {
  const parent = dirname(root)
  const app = resolve(root)
  for (let directory = app; directory !== dirname(directory); directory = dirname(directory)) {
    const workspacePath = join(directory, 'pnpm-workspace.yaml')
    const pnpmWorkspace = await readWorkspaceFile(workspacePath)
    if (pnpmWorkspace !== undefined) {
      if (directory !== app) return directory
      // pnpm also writes this file for install policies in standalone applications.
      let packages
      try {
        packages = parseYaml(pnpmWorkspace, { merge: true })?.packages
      } catch (cause) {
        throw new SyntaxError('Invalid workspace manifest ' + workspacePath, { cause })
      }
      if (Array.isArray(packages) && packages.every(pattern => typeof pattern === 'string')) return directory
    }

    const manifestPath = join(directory, 'package.json')
    const contents = await readWorkspaceFile(manifestPath)
    if (contents === undefined) continue
    let manifest
    try {
      manifest = JSON.parse(contents)
    } catch (cause) {
      throw new SyntaxError('Invalid workspace manifest ' + manifestPath, { cause })
    }
    if (Array.isArray(manifest?.workspaces) || Array.isArray(manifest?.workspaces?.packages)) return directory
  }
  return parent
}

async function snapshotConfig(root, project) {
  const require = createRequire(import.meta.url)
  const { nodeFileTrace } = require('next/dist/compiled/@vercel/nft')
  const workspace = await findWorkspace(root)
  const configuration = join(root, sourceConfig)
  const ignore = path => {
    const parts = path.split(/[\\/]/)
    if (isAbsolute(path) || parts[0] === '..' || parts.includes('node_modules') || parts.includes('.git')) return true
    const appPath = relative(root, join(workspace, path))
    return projectOutputs.has(appPath.split(sep, 1)[0])
  }
  const { fileList } = await nodeFileTrace([configuration], { base: workspace, processCwd: root, ignore })
  const snapshot = path => join(project, configDirectory, path)
  for (const path of fileList) {
    if (ignore(path)) continue
    const source = join(workspace, path)
    const entry = await lstat(source)
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    const target = entry.isSymbolicLink() ? relative(workspace, await realpath(source)) : undefined
    if (target !== undefined && ignore(target)) continue
    const destination = snapshot(path)
    await mkdir(dirname(destination), { recursive: true })
    if (target === undefined) {
      await copyFile(source, destination)
      continue
    }
    // Node resolves a linked module's relative imports from its real location.
    const linked = snapshot(target)
    const directory = (await stat(source)).isDirectory()
    if (directory) await mkdir(linked, { recursive: true })
    await symlink(process.platform === 'win32' && directory ? linked : relative(dirname(destination), linked),
      destination, directory ? 'junction' : 'file')
  }
  const target = snapshot(relative(workspace, configuration))
  const source = './' + relative(project, target).split(sep).map(encodeURIComponent).join('/')
  return config(source, relative(root, workspace))
}

export async function prepareNextProject(root, release, development) {
  const project = join(release, 'next')
  await mkdir(project)
  // Next watches the real project in development. Its config includes only this session's generated types.
  const include = development
    ? [ancestor + 'next-type-references.d.ts', ...appSources.map(path => ancestor + path), '.next/dev/types/**/*.ts']
    : ['next-env.d.ts', ...appSources, '.next/types/**/*.ts']
  const tsconfig = { extends: ancestor + 'tsconfig.next.json', include }
  await writeFile(join(project, 'tsconfig.next.json'), JSON.stringify(tsconfig) + '\n')
  if (development) return project

  // Keep Next's writable project files separate from the source project and other builds.
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (privateEntries.has(entry.name)) continue
    const source = join(root, entry.name)
    const input = entry.isSymbolicLink() ? await stat(source).catch(error => {
      if (error.code !== 'ENOENT') throw error
    }) : entry
    const destination = join(project, entry.name)
    if (input?.isDirectory()) {
      if (entry.name === 'public') await cp(source, destination, { recursive: true, dereference: true })
      else await symlink(process.platform === 'win32' ? source : relative(project, source), destination, 'junction')
    } else if (input?.isFile()) {
      if (process.platform === 'win32') await copyFile(source, destination)
      else await symlink(relative(project, source), destination, 'file')
    }
  }
  const stageConfig = await snapshotConfig(root, project)
  await writeFile(join(project, sourceConfig), stageConfig)
  return project
}
