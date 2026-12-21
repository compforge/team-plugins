import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { parseDocument } from 'yaml'

export interface Access {
  read: string[]
  write: string[]
  subscribe: string[]
}
export interface Role {
  id: string
  description: string
  instructions: string
  skills: string[]
  file: string
  board: Access
}
export interface Entry {
  source: 'project' | 'user'
  name: string
  description: string
  directory: string
}
export interface Team extends Entry {
  leader: Role
  members: Map<string, Role>
  warnings: string[]
}

const identifier = /^[a-z0-9]+(-[a-z0-9]+)*$/
const channel = /^[a-z][a-z0-9_-]*$/
export function topicChannel(topic: string): string {
  const [name, event, ...rest] = topic.split('.')
  if (!name || !event || rest.length || !channel.test(name) || !channel.test(event))
    throw new Error('Expected channel.event')
  return name
}
export function required(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Expected nonempty string for ${key}`)
  return value
}
function mapping(value: unknown): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== 'object')
    throw new Error('Expected YAML mapping')
  return value as Record<string, unknown>
}
function list(value: unknown, key: string): string[] {
  if (!Array.isArray(value)) throw new Error(`Expected list for ${key}`)
  const items = value.map((v) => required(v, key))
  if (new Set(items).size !== items.length) throw new Error(`Duplicate entry in ${key}`)
  return items
}
/**
 * @spec Board grants belong to this role alone. Omission grants no operations.
 * @case id=omitted-board,desc=`Leader can read changes`,expect=`Member without board has no access`
 * @link docs/architecture.md#board-contract
 */
function permissions(value: unknown): Access {
  if (value === undefined) return { read: [], write: [], subscribe: [] }
  const data = mapping(value)
  for (const key of Object.keys(data))
    if (!['read', 'write', 'subscribe'].includes(key)) throw new Error(`Unknown board field ${key}`)
  const read = list(data.read, 'board.read')
  const write = list(data.write, 'board.write')
  for (const key of [...read, ...write])
    if (!channel.test(key)) throw new Error(`Invalid channel ${key}`)
  const subscribe = data.subscribe === undefined ? [] : list(data.subscribe, 'board.subscribe')
  for (const topic of subscribe)
    if (!read.includes(topicChannel(topic)))
      throw new Error(`Subscription requires read access to ${topic}`)
  return { read, write, subscribe }
}

async function definition(directory: string, filename: string) {
  const path = join(directory, filename)
  const file = await realpath(path)
  const rel = relative(directory, file)
  if (rel === '..' || rel.startsWith('..' + sep)) throw new Error(`${path} escapes Team directory`)
  const info = await stat(file)
  if (!info.isFile() || info.size > 512 * 1024)
    throw new Error(`Expected definition file up to 512 KiB: ${path}`)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file))
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text)
  if (!match) throw new Error('Missing YAML front matter or body')
  const doc = parseDocument(match[1]!, { schema: 'core', uniqueKeys: true, stringKeys: true })
  if (doc.errors.length || doc.warnings.length)
    throw new Error((doc.errors[0] ?? doc.warnings[0])!.message)
  const data = mapping(doc.toJS({ maxAliasCount: 0 }))
  const description = required(data.description, 'description')
  return { file, data, description, instructions: required(match[2], 'body').trim() }
}

async function at<T>(path: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load()
  } catch (error) {
    throw new Error(`${path}: ${String(error)}`, { cause: error })
  }
}

/** Discovery never reads member instructions. Equal names retain both sources. */
export async function discover(cwd: string, home = homedir()) {
  const entries: Entry[] = []
  const errors: string[] = []
  for (const source of ['project', 'user'] as const) {
    const root = join(source === 'project' ? cwd : home, '.agents', 'teams')
    let files
    try {
      files = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(String(error))
      continue
    }
    for (const item of files) {
      if (!item.isDirectory() && !item.isSymbolicLink()) continue
      const path = join(root, item.name)
      try {
        const directory = await realpath(path)
        const { data, description } = await definition(directory, 'TEAM.md')
        if (!identifier.test(item.name) || data.name !== item.name)
          throw new Error('Team name must match directory')
        entries.push({ source, name: item.name, description, directory })
      } catch (error) {
        errors.push(`${path}/TEAM.md: ${String(error)}`)
      }
    }
  }
  return { entries, errors }
}

export async function loadTeam(entry: Entry): Promise<Team> {
  const directory = await realpath(entry.directory)
  const warnings: string[] = []
  async function role(id: string, filename: string) {
    return at(join(directory, filename), async () => {
      const { file, data, description, instructions } = await definition(directory, filename)
      const allowed = [
        'description',
        'skills',
        'board',
        ...(id === 'leader' ? ['name', 'spec', 'members'] : []),
      ]
      for (const key of Object.keys(data))
        if (!allowed.includes(key)) warnings.push(`${file}: unknown field ${key}`)
      const role: Role = {
        id,
        description,
        instructions,
        file,
        skills: data.skills === undefined ? [] : list(data.skills, 'skills'),
        board: permissions(data.board),
      }
      return { role, data }
    })
  }
  const { role: leader, data } = await role('leader', 'TEAM.md')
  const ids = await at(leader.file, async () => {
    if (data.spec !== undefined && data.spec !== '0.1')
      throw new Error('Unsupported Team spec (expected "0.1")')
    if (!identifier.test(entry.name) || data.name !== entry.name) throw new Error('Invalid team name')
    const ids = list(data.members, 'members')
    if (!ids.length || ids.some((id) => id === 'leader' || !identifier.test(id)))
      throw new Error('Invalid members')
    return ids
  })
  const members = new Map<string, Role>()
  for (const id of ids) members.set(id, (await role(id, `members/${id}.md`)).role)
  return { ...entry, directory, description: leader.description, leader, members, warnings }
}
