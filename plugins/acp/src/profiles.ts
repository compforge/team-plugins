import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { executionConfig, delegationDisabled, type Playbook } from '@compforge/teamwork'

const config = z.strictObject({
  profiles: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).default({}),
  roles: z.record(z.string(), z.unknown()).default({}),
})

/**
 * @spec Playbook packages can reference a host profile. Only the host supplies executables.
 * @link docs/sessions.md#role-profiles
 */
export async function resolveProfiles(
  playbook: Playbook,
  file = join(homedir(), '.teamwork', 'config.json'),
) {
  let source = '{}'
  try {
    source = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  let parsed: z.infer<typeof config>
  try {
    parsed = config.parse(JSON.parse(source))
  } catch (error) {
    throw new Error('Invalid host profiles in ' + file, { cause: error })
  }
  const { profiles, roles } = parsed
  if (Object.hasOwn(profiles, 'native'))
    throw new Error(file + ': native is reserved for host subagents')
  const commands = new Map<string, string[]>()
  for (const role of playbook.roles.values()) {
    const key = playbook.name + '/' + role.id
    const override = Object.hasOwn(roles, key) ? executionConfig(roles[key]) : {}
    role.config = { ...role.config, ...override }
    if (delegationDisabled(playbook, role)) continue
    const profile = role.config.profile
    if (profile === undefined || profile === 'native') continue
    if (!Object.hasOwn(profiles, profile))
      throw new Error(key + ' requires an available ACP profile: ' + profile)
    commands.set(role.id, profiles[profile]!)
  }
  return commands
}
