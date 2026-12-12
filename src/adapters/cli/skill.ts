import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { WorkflowAccessError } from '../../access/index.js'

const skill = 'workflow-builder'
const receipt = '.adw-install.json'

function digest(files: Map<string, Buffer>) {
  const hash = createHash('sha256')
  for (const name of [...files.keys()].sort()) {
    const data = files.get(name)!
    hash.update(JSON.stringify([name, data.length])).update(data)
  }
  return hash.digest('hex')
}

async function directoryExists(path: string) {
  try {
    if (!(await lstat(path)).isDirectory()) throw invalid(`Skill requires a regular directory at ${path}`)
    return true
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

async function readTree(directory: string, prefix = '', files = new Map<string, Buffer>()) {
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    const name = prefix + entry.name
    if (entry.isDirectory()) await readTree(directory, name + '/', files)
    else if (entry.isFile()) files.set(name, await readFile(join(directory, name)))
    else throw invalid(`Skill requires regular files and directories: ${name}`)
  }
  return files
}

function inspect(files: Map<string, Buffer>, sha256: string, version: string) {
  const raw = files.get(receipt)
  files.delete(receipt)
  const actual = digest(files)
  if (!raw) return { state: actual === sha256 ? 'current' : 'unmanaged', installedVersion: null }
  let metadata
  try { metadata = JSON.parse(raw.toString()) }
  catch { return { state: 'modified', installedVersion: null } }
  const installedVersion = typeof metadata?.version === 'string' ? metadata.version : null
  const state = !installedVersion || actual !== metadata.sha256 ? 'modified'
    : actual === sha256 && installedVersion === version ? 'current' : 'outdated'
  return { state, installedVersion }
}

export async function manageProjectWorkflowSkill(action: string, backup: boolean) {
  const agents = resolve(process.cwd(), '.agents')
  const skills = join(agents, 'skills')
  const directory = join(skills, skill)
  const source = new URL(`../../../skills/${skill}/`, import.meta.url)
  const version: string = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')).version
  const references = await readdir(new URL('references/', source), { withFileTypes: true })
  const resources = ['SKILL.md', 'agents/openai.yaml', ...references
    .filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => `references/${entry.name}`)]
  const files = new Map<string, Buffer>()
  for (const name of resources) files.set(name, await readFile(new URL(name, source)))
  const sha256 = digest(files)
  const exists = await directoryExists(agents) && await directoryExists(skills) && await directoryExists(directory)
  const status = exists ? inspect(await readTree(directory), sha256, version) : { state: 'missing', installedVersion: null }
  const info = { skill, path: join(directory, 'SKILL.md'), packagedVersion: version }
  if (action === 'status' || status.state === 'current') return { ...info, ...status, created: false }
  if (exists && (action !== 'update' || (status.state !== 'outdated' && !backup))) {
    throw invalid(`Existing Skill is ${status.state}. Review it before using skill update${status.state === 'outdated' ? '' : ' --backup'}.`)
  }

  if (!await directoryExists(agents)) await mkdir(agents)
  if (!await directoryExists(skills)) await mkdir(skills)
  // Stage outside the discovery path. Preserve every replaced tree, including local additions.
  const staging = await mkdtemp(join(agents, '.adw-install-'))
  let backupPath: string | undefined
  try {
    for (const name of ['agents', 'references']) await mkdir(join(staging, name))
    files.set(receipt, Buffer.from(JSON.stringify({ version, sha256 }) + '\n'))
    for (const [name, data] of files) await writeFile(join(staging, name), data, { flag: 'wx', mode: 0o600 })
    if (exists) {
      backupPath = join(await mkdtemp(join(agents, 'workflow-builder-backup-')), skill)
      await rename(directory, backupPath)
    }
    try { await rename(staging, directory) }
    catch (error) {
      if (backupPath && !await directoryExists(directory)) await rename(backupPath, directory)
      throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return { ...info, state: 'current', installedVersion: version, created: !exists, ...(backupPath ? { backupPath } : {}) }
}

function invalid(message: string): WorkflowAccessError { return new WorkflowAccessError('WORKFLOW_REQUEST_INVALID', message) }
