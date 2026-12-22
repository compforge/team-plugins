import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import { dirname, join, relative, sep } from 'node:path'
import { parseDocument } from 'yaml'

export interface Writer {
  name: string
  file: string
  topic: string
  description: string
  input: Record<string, unknown>
  validate: ValidateFunction
}
export interface ExecutionConfig {
  profile?: string
  model?: string
}
export interface PlaybookConfig {
  maxGoals?: number
  maxMembers?: number
}
export interface RoleConfig extends ExecutionConfig {
  maxMembers?: number
}
export interface Role {
  config: RoleConfig
  id: string
  description: string
  instructions: string
  skills: string[]
  file: string
  subscribe: string[]
  writers: Map<string, Writer>
}
export interface Entry {
  source: 'project' | 'user'
  name: string
  description: string
  directory: string
}
export interface Playbook extends Entry {
  config: PlaybookConfig
  authority: string
  leader: Role
  roles: Map<string, Role>
  warnings: string[]
}

const identifier = /^[a-z0-9]+(-[a-z0-9]+)*$/
function checkTopic(value: unknown) {
  const topic = required(value, 'topic')
  if (!/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/.test(topic))
    throw new Error('Expected channel.event: ' + topic)
  return topic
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
async function inside(directory: string, filename: string) {
  const path = join(directory, filename)
  const file = await realpath(path)
  const rel = relative(directory, file)
  if (rel === '..' || rel.startsWith('..' + sep)) throw new Error(`${path} escapes Playbook directory`)
  return file
}

async function optionalPath(directory: string, filename: string) {
  try {
    await lstat(join(directory, filename))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  return inside(directory, filename)
}

async function contents(file: string) {
  const info = await stat(file)
  if (!info.isFile() || info.size > 512 * 1024)
    throw new Error(`Expected definition file up to 512 KiB: ${file}`)
  return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file))
}
async function definition(directory: string, filename: string) {
  const file = await inside(directory, filename)
  const text = await contents(file)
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

/** Discovery never reads role instructions. Equal names retain both sources. */
export async function discover(cwd: string, home = homedir()) {
  const entries: Entry[] = []
  const errors: string[] = []
  for (const source of ['project', 'user'] as const) {
    const root = join(source === 'project' ? cwd : home, '.agents', 'playbooks')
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
        const { data, description } = await definition(directory, 'PLAYBOOK.md')
        if (!identifier.test(item.name) || data.name !== item.name)
          throw new Error('Playbook name must match directory')
        entries.push({ source, name: item.name, description, directory })
      } catch (error) {
        errors.push(`${path}/PLAYBOOK.md: ${String(error)}`)
      }
    }
  }
  return { entries, errors }
}

// A fresh validator keeps identifiers and references local to one tool.
function compile(input: Record<string, unknown>) {
  if (input.type !== 'object') throw new Error('Expected object input schema')
  function check(value: unknown) {
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (
        (key === '$ref' || key === '$dynamicRef') &&
        (typeof child !== 'string' || !child.startsWith('#'))
      )
        throw new Error('Only local schema references are supported')
      if (key === '$async') throw new Error('Async validation is unsupported')
      check(child)
    }
  }
  check(input)
  return new Ajv2020({ strict: false, ownProperties: true, validateFormats: false }).compile(input)
}

/**
 * @spec One role owns the sole writer for each exact topic. Subscriptions never grant write access.
 * @link docs/architecture.md#board-contract
 */
async function writersFor(directory: string, filename: string, topics: Map<string, string>) {
  const writers = new Map<string, Writer>()
  const folder = join(dirname(filename), 'tools')
  const path = await optionalPath(directory, folder)
  if (!path) return writers
  for (const entry of (await readdir(path)).sort()) {
    if (!entry.endsWith('.md')) continue
    const relativeFile = join(folder, entry)
    await at(join(directory, relativeFile), async () => {
      const { file, data, description, instructions } = await definition(directory, relativeFile)
      for (const key of Object.keys(data))
        if (!['name', 'description', 'operation', 'topic', 'input'].includes(key))
          throw new Error('Unknown tool field ' + key)
      const name = required(data.name, 'name')
      if (!identifier.test(name) || entry !== name + '.md') throw new Error('Invalid tool name ' + name)
      if (data.operation !== 'write') throw new Error('Expected operation write')
      const topic = checkTopic(data.topic)
      if (topics.has(topic))
        throw new Error('Duplicate writer for ' + topic + ' in ' + topics.get(topic))
      const input = mapping(data.input)
      const validate = compile(input)
      writers.set(name, {
        name,
        file,
        topic,
        description: description + '\n' + instructions,
        input,
        validate,
      })
      topics.set(topic, file)
    })
  }
  return writers
}

export function executionConfig(value: unknown): ExecutionConfig {
  const data = mapping(value)
  for (const key of Object.keys(data)) {
    if (key !== 'model' && key !== 'profile') throw new Error('Unknown execution config field ' + key)
    required(data[key], key)
  }
  return data
}

function memberLimit(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Expected a non-negative safe integer for maxMembers')
  return value
}

function playbookConfig(value: unknown): PlaybookConfig {
  const data = mapping(value)
  for (const key of Object.keys(data))
    if (key !== 'maxMembers' && key !== 'maxGoals')
      throw new Error('Unknown Playbook config field ' + key)
  const config: PlaybookConfig = {}
  if (Object.hasOwn(data, 'maxMembers')) config.maxMembers = memberLimit(data.maxMembers)
  if (Object.hasOwn(data, 'maxGoals')) {
    const { maxGoals } = data
    if (typeof maxGoals !== 'number' || !Number.isSafeInteger(maxGoals) || maxGoals < 1)
      throw new Error('Expected a positive safe integer for maxGoals')
    config.maxGoals = maxGoals
  }
  return config
}

export function roleConfig(value: unknown): RoleConfig {
  const data = mapping(value)
  if (!Object.hasOwn(data, 'maxMembers')) return executionConfig(data)
  const { maxMembers, ...execution } = data
  return { ...executionConfig(execution), maxMembers: memberLimit(maxMembers) }
}

async function loadConfig<T>(directory: string, filename: string, parse: (value: unknown) => T) {
  const config = join(dirname(filename), 'config.json')
  return at(join(directory, config), async () => {
    const path = await optionalPath(directory, config)
    return parse(path ? JSON.parse(await contents(path)) : {})
  })
}

async function loadAuthority(directory: string) {
  const rules: string[] = []
  for (const level of ['act', 'inform', 'consult']) {
    const filename = 'authority/' + level + '.md'
    await at(join(directory, filename), async () => {
      const path = await optionalPath(directory, filename)
      if (!path) return
      const rule = (await contents(path)).trim()
      if (rule) rules.push(level + ':\n' + rule)
    })
  }
  return rules.length
    ? [
        'Apply these rules before acting. Act independently, inform the specified recipients without waiting, or consult the human through the Leader and wait for explicit approval of this action and target. The highest matching level wins. Keep all notification obligations. Silence and Board posts never authorize action. Continue independent work. Host permissions and checks still apply.',
        ...rules,
      ].join('\n\n')
    : ''
}

export async function loadPlaybook(entry: Entry): Promise<Playbook> {
  const directory = await realpath(entry.directory)
  const warnings: string[] = []
  const topics = new Map<string, string>()
  async function role(id: string, filename: string) {
    return at(join(directory, filename), async () => {
      const { file, data, description, instructions } = await definition(directory, filename)
      const allowed = [
        'description',
        'skills',
        'subscribe',
        ...(id === 'leader' ? ['name', 'spec', 'roles'] : []),
      ]
      for (const key of Object.keys(data))
        if (!allowed.includes(key)) warnings.push(`${file}: unknown field ${key}`)
      if ('board' in data)
        throw new Error('Legacy board grants are unsupported. Use tools/ and subscribe.')
      const role: Role = {
        id,
        config: id === 'leader' ? {} : await loadConfig(directory, filename, roleConfig),
        description,
        instructions,
        file,
        skills: data.skills === undefined ? [] : list(data.skills, 'skills'),
        subscribe: data.subscribe === undefined ? [] : list(data.subscribe, 'subscribe').map(checkTopic),
        writers: await writersFor(directory, filename, topics),
      }
      return { role, data }
    })
  }
  const { role: leader, data } = await role('leader', 'PLAYBOOK.md')
  const ids = await at(leader.file, async () => {
    if (data.spec !== undefined && data.spec !== '0.3')
      throw new Error('Unsupported Playbook spec (expected "0.3")')
    if (!identifier.test(entry.name) || data.name !== entry.name)
      throw new Error('Invalid playbook name')
    if ('members' in data) throw new Error('Unsupported Playbook field members. Declare roles instead.')
    const ids = list(data.roles, 'roles')
    if (!ids.length || ids.some((id) => id === 'leader' || id === 'main' || !identifier.test(id)))
      throw new Error('Invalid roles')
    return ids
  })
  const roles = new Map<string, Role>()
  for (const id of ids) roles.set(id, (await role(id, `roles/${id}/ROLE.md`)).role)
  for (const role of [leader, ...roles.values()])
    for (const topic of role.subscribe)
      if (!topics.has(topic)) throw new Error(role.file + ': no writer for ' + topic)
  return {
    ...entry,
    config: await loadConfig(directory, 'PLAYBOOK.md', playbookConfig),
    authority: await loadAuthority(directory),
    directory,
    description: leader.description,
    leader,
    roles,
    warnings,
  }
}
