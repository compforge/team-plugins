import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { executionConfig, required, type Playbook } from './loader/index.js'
import { delegationDisabled } from './runtime/manager.js'

export interface Harness {
  name: string
  type: string
  command?: string[]
  env?: Record<string, string>
}
export type ResolvedHarness = Harness & {
  fingerprint: string
  codexHomeId?: string
} & ({ backend: 'codex-app-server' | 'dsh' } | { backend: 'acp'; command: string[] })

function object(value: unknown, fields?: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object')
  if (fields && Object.keys(value).some((key) => !fields.includes(key))) throw new Error('Unknown field')
  return value as Record<string, unknown>
}

function parseHarness(value: unknown): Harness {
  const data = object(value, ['name', 'type', 'command', 'env'])
  const name = required(data.name, 'name')
  const type = required(data.type, 'type')
  if (name === 'native') throw new Error('native is reserved for the current host')
  const harness: Harness = { name, type }
  if (data.command !== undefined) {
    if (!Array.isArray(data.command) || !data.command.length)
      throw new Error(name + ' requires a nonempty command array')
    harness.command = data.command.map((part) => required(part, 'command'))
  }
  if (data.env !== undefined) {
    const env = object(data.env)
    for (const [key, value] of Object.entries(env)) {
      if (!key || /[=\0]/.test(key) || typeof value !== 'string' || value.includes('\0'))
        throw new Error(name + ' has an invalid environment entry')
    }
    if (env.CODEX_HOME !== undefined && !isAbsolute(env.CODEX_HOME as string))
      throw new Error(name + ' requires an absolute CODEX_HOME')
    harness.env = env as Record<string, string>
  }
  return harness
}

export async function readHarnessConfig(file = join(homedir(), '.teamwork', 'config.json')) {
  let source = '{}'
  try {
    source = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const harnesses = new Map<string, Harness>()
  try {
    let parsed: unknown
    try {
      parsed = JSON.parse(source)
    } catch {
      throw new Error('Invalid JSON')
    }
    const data = object(parsed, ['harnesses', 'roles'])
    if (data.harnesses !== undefined) {
      if (!Array.isArray(data.harnesses))
        throw new Error('harnesses must be an array of named entries. See docs/harness.md')
      for (const value of data.harnesses) {
        const harness = parseHarness(value)
        if (harnesses.has(harness.name)) throw new Error('Duplicate harness ' + harness.name)
        harnesses.set(harness.name, harness)
      }
    }
    return {
      harnesses,
      roles: data.roles === undefined ? ({} as Record<string, unknown>) : object(data.roles),
    }
  } catch (error) {
    throw new Error('Invalid Teamwork configuration in ' + file + ' (' + (error as Error).message + ')')
  }
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

// Inspector can match a binding to a trusted local directory without journaling paths.
export function codexHome(env?: Record<string, string>) {
  const path = resolve(
    env?.CODEX_HOME ?? (process.env.CODEX_HOME || join(env?.HOME ?? homedir(), '.codex')),
  )
  return { path, id: digest(path) }
}

/** @spec Only host configuration can supply launch arguments and environment.
 * @case id=native-name,desc=two names select the host type,expect=independent native clients
 * @link docs/harness.md#角色配置
 */
export async function resolveHarnesses(
  playbook: Playbook,
  host: 'codex' | 'dsh',
  options: {
    file?: string
    adapters?: ReadonlyMap<string, () => string[] | undefined>
  } = {},
) {
  const { file, adapters } = options
  const { harnesses, roles } = await readHarnessConfig(file)
  const resolved = new Map<string, ResolvedHarness>()
  for (const role of playbook.roles.values()) {
    const key = playbook.name + '/' + role.id
    if (Object.hasOwn(roles, key)) role.config = { ...role.config, ...executionConfig(roles[key]) }
    if (delegationDisabled(playbook, role)) continue
    const name = role.config.harness ?? 'native'
    const configured = harnesses.get(name)
    if (!configured && name !== 'native' && name !== host && !adapters?.has(name))
      throw new Error(key + ' references unknown harness ' + name)
    const harness: Harness = configured ?? { name, type: name === 'native' ? host : name }
    const { type, env } = harness
    const command = type === host ? undefined : (harness.command ?? adapters?.get(type)?.())
    const home = type === 'codex' ? codexHome(env) : undefined
    const fingerprint = digest(
      JSON.stringify([
        command,
        Object.entries(env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
        home?.id,
      ]),
    )
    const target = { ...harness, fingerprint, codexHomeId: home?.id }
    if (type !== host) {
      if (!command)
        throw new Error(
          key +
            ' requires an ACP command for harness ' +
            name +
            '. Install the ' +
            type +
            ' adapter or set command in ~/.teamwork/config.json',
        )
      resolved.set(role.id, { ...target, backend: 'acp', command })
    } else {
      if (host === 'dsh' && env && Object.keys(env).length)
        throw new Error(key + ' cannot isolate env for native DSH harness ' + name)
      resolved.set(role.id, { ...target, backend: host === 'codex' ? 'codex-app-server' : 'dsh' })
    }
  }
  return resolved
}
