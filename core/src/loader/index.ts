import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix } from 'node:path'
import { parseDocument } from 'yaml'
import { PlaybookFiles, addLinks, catalog, contents, type Layer, type PlaybookFile } from './files.js'

export interface ExecutionConfig {
  harness?: string
  models?: string[]
}
export interface PlaybookConfig {
  maxGoals?: number
  maxMembers?: number
}
export interface RoleConfig extends ExecutionConfig {
  maxMembers?: number
}
export interface Role {
  readonly identity: string
  config: RoleConfig
  id: string
  description: string
  instructions: string
  links: Map<string, string>
  skills: string[]
  file: string
  watch: string[]
}
export interface Entry extends Layer {
  layers?: Layer[]
  name: string
  description: string
}
export interface Playbook extends Entry {
  spec: '0.4'
  files: PlaybookFile[]
  config: PlaybookConfig
  authority: string
  leader: Role
  roles: Map<string, Role>
  warnings: string[]
}

const identifier = /^[a-z0-9]+(-[a-z0-9]+)*$/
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
async function definition(file: string) {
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

/** Discovery reads only the effective manifest. Role validation belongs to activation. */
export async function discover(cwd: string, home = homedir()) {
  const entries: Entry[] = []
  const errors: string[] = []
  const groups = await catalog(cwd, home, errors)
  for (const [name, roots] of groups) {
    try {
      const layers: Layer[] = []
      for (const root of roots) {
        const directory = await realpath(root.directory)
        if (!layers.some((layer) => layer.directory === directory))
          layers.push({ source: root.source, directory })
      }
      const manifest = await new PlaybookFiles(layers).required('PLAYBOOK.md')
      const { data, description } = await at(manifest, () => definition(manifest))
      if (!identifier.test(name) || data.name !== name)
        throw new Error('Playbook name must match directory')
      entries.push({ ...layers[0]!, layers, name, description })
    } catch (error) {
      errors.push(`${name}/PLAYBOOK.md: ${String(error)}`)
    }
  }
  return { entries, errors }
}

export function executionConfig(value: unknown): ExecutionConfig {
  const data = mapping(value)
  for (const key of Object.keys(data)) {
    if (key === 'harness') required(data[key], key)
    else if (key === 'models') {
      if (!list(data[key], key).length) throw new Error('Expected at least one entry in models')
    } else if (key === 'model')
      throw new Error('Unknown execution config field model. Use models: ["id"]')
    else throw new Error('Unknown execution config field ' + key)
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

async function loadConfig<T>(files: PlaybookFiles, filename: string, parse: (value: unknown) => T) {
  const path = await files.optional(posix.join(posix.dirname(filename), 'config.json'))
  return path ? at(path, async () => parse(JSON.parse(await contents(path)))) : parse({})
}

async function loadAuthority(files: PlaybookFiles, links: Map<string, string>) {
  const rules: string[] = []
  for (const level of ['act', 'inform', 'consult']) {
    const filename = 'authority/' + level + '.md'
    const path = await files.optional(filename)
    if (!path) continue
    const rule = (await at(path, () => contents(path))).trim()
    await addLinks(files, links, filename, rule)
    if (rule) rules.push(level + ':\n' + rule)
  }
  return rules.length
    ? [
        'Apply these rules before acting. Act independently, inform the specified recipients without waiting, or consult the human through the Leader and wait for explicit approval of this action and target. The highest matching level wins. Keep all notification obligations. Silence and Board posts never authorize action. Continue independent work. Host permissions and checks still apply.',
        ...rules,
      ].join('\n\n')
    : ''
}

export async function loadPlaybook(entry: Entry): Promise<Playbook> {
  const layers = entry.layers ?? [{ source: entry.source, directory: await realpath(entry.directory) }]
  const files = new PlaybookFiles(layers)
  await files.references()
  const commonLinks = new Map<string, string>()
  const authority = await loadAuthority(files, commonLinks)
  const warnings: string[] = []
  async function role(id: string, filename: string) {
    const file = await files.required(filename)
    return at(file, async () => {
      const { data, description, instructions } = await definition(file)
      if (id === 'leader' && data.spec !== '0.4')
        throw new Error('Unsupported Playbook spec (expected "0.4")')
      if ('subscribe' in data) throw new Error('Unsupported field subscribe. Declare watch instead.')
      const allowed = [
        'description',
        'skills',
        'watch',
        ...(id === 'leader' ? ['name', 'spec', 'roles'] : []),
      ]
      for (const key of Object.keys(data))
        if (!allowed.includes(key)) warnings.push(`${file}: unknown field ${key}`)
      if ('board' in data) throw new Error('Legacy board grants are unsupported.')
      const links = new Map(commonLinks)
      await addLinks(files, links, filename, instructions)
      const role: Role = {
        id,
        identity: entry.name + '/' + id,
        config: id === 'leader' ? {} : await loadConfig(files, filename, roleConfig),
        description,
        instructions,
        links,
        file,
        skills: data.skills === undefined ? [] : list(data.skills, 'skills'),
        watch: data.watch === undefined ? [] : list(data.watch, 'watch'),
      }
      return { role, data }
    })
  }
  const { role: leader, data } = await role('leader', 'PLAYBOOK.md')
  const ids = await at(leader.file, async () => {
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
  return {
    ...entry,
    spec: '0.4',
    config: await loadConfig(files, 'PLAYBOOK.md', playbookConfig),
    authority,
    files: [...files.selected.values()],
    ...layers[0]!,
    layers,
    description: leader.description,
    leader,
    roles,
    warnings,
  }
}
