import { lstat, mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { WorkflowAccessError } from '../../access/index.js'
import { writeWorkflowFileWith } from './files.js'

const skill = 'workflow-builder'

export async function installProjectWorkflowSkill() {
  const project = resolve(process.cwd())
  const agents = join(project, '.agents')
  const skills = join(agents, 'skills')
  const directory = join(skills, skill)
  const source = new URL(`../../../skills/${skill}/`, import.meta.url)
  const references = await readdir(new URL('references/', source), { withFileTypes: true })
  const resources = ['SKILL.md', 'agents/openai.yaml', ...references
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => `references/${entry.name}`).sort()]
  const files = await Promise.all(resources.map(async resource => ({
    path: join(directory, resource),
    content: await readFile(new URL(resource, source)),
  })))

  await ensureDirectory(agents)
  await ensureDirectory(skills)
  const path = join(directory, 'SKILL.md')
  if (!await ensureDirectory(directory)) {
    for (const file of files) {
      if (!await matchesRegularFile(file.path, file.content)) {
        throw invalid(`A different ${skill} Skill already exists at ${directory}. Review the existing files before replacing them.`)
      }
    }
    return { skill, path, created: false }
  }

  const written: string[] = []
  const createdDirectories = [directory]
  try {
    for (const name of ['agents', 'references']) {
      const child = join(directory, name)
      await mkdir(child)
      createdDirectories.push(child)
    }
    for (const file of files) {
      written.push(await writeWorkflowFileWith(file.path, temporary => writeFile(temporary, file.content, { flag: 'wx' })))
    }
  } catch (error: unknown) {
    for (const file of written) await unlink(file).catch(() => {})
    for (const child of createdDirectories.reverse()) await rmdir(child).catch(() => {})
    throw error
  }
  return { skill, path, created: true }
}

async function ensureDirectory(path: string): Promise<boolean> {
  try { await mkdir(path); return true }
  catch (error: unknown) {
    if (hasCode(error, 'EEXIST') && (await lstat(path)).isDirectory()) return false
    if (hasCode(error, 'EEXIST')) throw invalid(`Skill installation requires a regular directory at ${path}`)
    throw error
  }
}

async function matchesRegularFile(path: string, expected: Buffer): Promise<boolean> {
  try {
    return (await lstat(dirname(path))).isDirectory() && (await lstat(path)).isFile()
      && (await readFile(path)).equals(expected)
  } catch (error: unknown) {
    if (hasCode(error, 'ENOENT')) return false
    throw error
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function invalid(message: string): WorkflowAccessError { return new WorkflowAccessError('WORKFLOW_REQUEST_INVALID', message) }
