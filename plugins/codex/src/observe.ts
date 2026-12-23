import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname } from 'node:path'
import type { BoardBinding } from '@compforge/teamwork'
import { hookPath, maxHookLength } from './hook-path.js'

// One hook listener per Main Session, independent of the number of Boards.
export async function observeLeader(thread: string, run: BoardBinding) {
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
    })
  })
  server.listen(path)
  await once(server, 'listening')
  return () => server.close()
}
