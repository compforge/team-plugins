import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { executionConfig, delegationDisabled, type Playbook } from '@compforge/teamwork'

const config = z.strictObject({
  harnesses: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).default({}),
  roles: z.record(z.string(), z.unknown()).default({}),
})

/**
 * @spec A matching harness runs natively even when an ACP command exists for other hosts.
 * Only the host supplies executables.
 * @link docs/sessions.md#role-harnesses
 */
export async function resolveHarnesses(
  playbook: Playbook,
  host: 'codex' | 'dsh',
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
    throw new Error('Invalid Teamwork configuration in ' + file, { cause: error })
  }
  const { harnesses, roles } = parsed
  if (Object.hasOwn(harnesses, 'native'))
    throw new Error(file + ': native is reserved for the host backend')
  const commands = new Map<string, string[]>()
  for (const role of playbook.roles.values()) {
    const key = playbook.name + '/' + role.id
    const override = Object.hasOwn(roles, key) ? executionConfig(roles[key]) : {}
    role.config = { ...role.config, ...override }
    if (delegationDisabled(playbook, role)) continue
    const harness = role.config.harness
    if (harness === undefined || harness === 'native' || harness === host) continue
    if (!Object.hasOwn(harnesses, harness))
      throw new Error(key + ' requires an ACP command for harness ' + harness)
    commands.set(role.id, harnesses[harness]!)
  }
  return commands
}
