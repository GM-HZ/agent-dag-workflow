import { lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const check = args.length === 1 && args[0] === '--check'
if (args.length > 0 && !check) throw new Error('Usage: node scripts/sync-codex-plugin.mjs [--check]')

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const plugin = resolve(root, 'integrations/codex/agent-dag-workflow')
const source = resolve(root, 'skills/workflow-builder')
const target = resolve(plugin, 'skills/workflow-builder')
const references = await referenceFiles(source)
const skillFiles = ['SKILL.md', 'agents/openai.yaml', ...references]
const mismatches = []

for (const file of skillFiles) await syncFile(resolve(source, file), resolve(target, file))
await syncFile(resolve(root, 'scripts/agent-workflow.mjs'), resolve(plugin, 'scripts/agent-workflow.mjs'))
for (const file of await referenceFiles(target, { optional: true })) {
  if (references.includes(file)) continue
  const path = resolve(target, file)
  if (check) mismatches.push(`Obsolete ${relative(root, path)}`)
  else await unlink(path)
}

const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const manifestPath = resolve(plugin, '.codex-plugin/plugin.json')
const manifest = await readFile(manifestPath, 'utf8')
if (JSON.parse(manifest).version !== version) {
  if (check) mismatches.push(`${relative(root, manifestPath)} version should be ${version}`)
  else {
    const synchronized = manifest.replace(/("version"\s*:\s*")[^"]+(")/, (_match, prefix, suffix) => `${prefix}${version}${suffix}`)
    if (JSON.parse(synchronized).version !== version) throw new Error('Could not synchronize the Codex Plugin version')
    await writeFile(manifestPath, synchronized)
  }
}

if (mismatches.length > 0) {
  process.exitCode = 1
  console.error(`${mismatches.join('\n')}\nRun node scripts/sync-codex-plugin.mjs to update the mirror.`)
}

async function referenceFiles(directory, { optional = false } = {}) {
  const path = resolve(directory, 'references')
  let files
  try { files = await readdir(path, { withFileTypes: true }) }
  catch (error) {
    if (optional && error.code === 'ENOENT') return []
    throw error
  }
  return files.filter(file => file.name.endsWith('.md')).map(file => {
    if (!file.isFile()) throw new Error(`Expected a regular Skill reference file at ${resolve(path, file.name)}`)
    return `references/${file.name}`
  }).sort()
}

async function syncFile(sourcePath, targetPath) {
  const expected = await readFile(sourcePath)
  let actual
  try {
    if (!(await lstat(targetPath)).isFile()) throw new Error(`Expected a regular file at ${targetPath}`)
    actual = await readFile(targetPath)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (actual?.equals(expected)) return
  if (check) mismatches.push(`${actual === undefined ? 'Missing' : 'Out of sync'} ${relative(root, targetPath)}`)
  else {
    await mkdir(dirname(targetPath), { recursive: true })
    await writeFile(targetPath, expected)
  }
}
