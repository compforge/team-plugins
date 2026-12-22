import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const maxHookLength = 1024 * 1024

// Keep the socket path short even on macOS. Never interpret a hook field as a path.
export function hookPath(thread: string) {
  const key = createHash('sha256').update(thread).digest('hex').slice(0, 20)
  return join(homedir(), '.teamwork', 'h-' + key)
}
