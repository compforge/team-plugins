import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname } from 'node:path'
import type { BoardBinding } from '@compforge/teamwork'
import { hookPath, maxHookLength } from './hook-path.js'

/**
 * @spec Only a live Leader can attribute a native action to a bound Playbook member.
 * @case id=foreign-child,desc=Unrelated child in the Leader thread,expect=No observation
 * @link docs/observation.md
 */
export async function observeLeader(
  thread: string,
  run: BoardBinding,
  resolve: (target: string) => { run: BoardBinding; role: string } | undefined,
) {
  if (process.env.TEAMWORK_OBSERVATION === 'off') return
  const path = hookPath(thread)
  if (Buffer.byteLength(path) > 103) throw new Error('Hook socket path too long')
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const server = createServer((socket) => {
    let data = ''
    socket.on('error', () => socket.destroy())
    socket.setTimeout(500, () => socket.destroy())
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      data += chunk
      if (data.length > maxHookLength) socket.destroy()
    })
    socket.on('end', () => {
      if (run.closed || data.length > maxHookLength) return
      if (data === 'input') return run.userInput()
      if (data.startsWith('input ')) return run.userInput(data.slice('input '.length))
      if (data.length > 160) return
      const [action, target] = data.split(' ')
      if (!target || (action !== 'message' && action !== 'followup' && action !== 'interrupt')) return
      const bound = resolve(target)
      if (bound) bound.run.leaderAction(bound.role, action)
    })
  })
  server.listen(path)
  await once(server, 'listening')
  return () => server.close()
}
