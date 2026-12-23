import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer, type ServerContext } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { messageTools } from './messages.js'
import type { Seat } from '@compforge/teamwork'

export function output(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] }
}
/** @spec Deliver reminders only after a member tool succeeds on its own connection. */
export function memberOutput({ run, id }: Seat, value: object) {
  if (id === 'main') return output(value)
  return output({ ...value, reminder: run.takeReminder(id) })
}
export function boardTools(
  mcp: McpServer,
  playbook: string,
  resolve: (ctx: ServerContext) => Seat,
  onProgress?: () => void,
) {
  for (const tool of messageTools) {
    if (tool.name === 'write_goal') continue
    mcp.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.memberSchema(playbook) },
      (args: Record<string, unknown>, ctx: ServerContext) => {
        const seat = resolve(ctx)
        const result = tool.call(seat, args)
        if (tool.name === 'post_message' && 'kind' in args && args.kind === 'progress') onProgress?.()
        return memberOutput(seat, result)
      },
    )
  }
}
function tools({ run, id }: Seat) {
  const mcp = new McpServer({ name: 'teamwork', version: '0.1.0' })
  boardTools(mcp, run.playbook.name, () => ({ run, id }))
  return mcp
}

// The ACP adapter launches a stdio process. Keep the Board and role binding in
// the host. The relay just copies MCP frames over a private local socket.
const relay = `
const socket=require('node:net').connect(process.argv[1])
socket.on('close',()=>process.stdin.destroy())
socket.on('error',()=>{process.exitCode=1})
process.stdin.pipe(socket).pipe(process.stdout)
`
export async function serveMember(seat: Seat) {
  let initialized = false
  const endpoint = await listenMcp(() => {
    const mcp = tools(seat)
    mcp.server.oninitialized = () => {
      initialized = true
    }
    return mcp
  })
  return {
    get initialized() {
      return initialized
    },
    config: { name: 'teamwork', command: process.execPath, args: ['-e', relay, endpoint.path], env: [] },
    close: endpoint.close,
  }
}

export async function listenMcp(create: (socket: Socket) => McpServer) {
  const dir = await mkdtemp(join(tmpdir(), 'tw-'))
  const path = join(dir, 'mcp')
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    const mcp = create(socket)
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      sockets.delete(socket)
      void mcp.close().catch(() => {})
    })
    void mcp.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy())
  })
  async function close() {
    const done = server.listening
      ? new Promise<void>((resolve) => server.close(() => resolve()))
      : undefined
    for (const socket of sockets) socket.destroy()
    await done
    await rm(dir, { recursive: true, force: true })
  }
  try {
    server.listen(path)
    await once(server, 'listening')
    return { path, close }
  } catch (error) {
    await close()
    throw error
  }
}
