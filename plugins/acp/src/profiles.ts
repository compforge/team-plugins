import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { memberConfig, type Team } from '@compforge/teamwork'

const config = z.strictObject({
  profiles: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).default({}),
  members: z.record(z.string(), z.unknown()).default({}),
})

/**
 * @spec Team packages can reference a host profile. Only the host supplies executables.
 * @link docs/sessions.md#member-profiles
 */
export async function resolveProfiles(team: Team, file = join(homedir(), '.teamwork', 'config.json')) {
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
  const { profiles, members } = parsed
  if (Object.hasOwn(profiles, 'native'))
    throw new Error(file + ': native is reserved for host subagents')
  const commands = new Map<string, string[]>()
  for (const role of team.members.values()) {
    const key = team.name + '/' + role.id
    const override = Object.hasOwn(members, key) ? memberConfig(members[key]) : {}
    role.config = { ...role.config, ...override }
    const profile = role.config.profile
    if (profile === undefined || profile === 'native') continue
    if (!Object.hasOwn(profiles, profile))
      throw new Error(key + ' requires an available ACP profile: ' + profile)
    commands.set(role.id, profiles[profile]!)
  }
  return commands
}
