import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer, type ServerContext, type CallToolResult } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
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
type Forward = (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>
export function boardTools(
  mcp: McpServer,
  resolve: (ctx: ServerContext) => Seat | Forward,
  bound?: Seat,
  onProgress?: () => void,
  bindings?: (ctx: ServerContext) => unknown,
  leaderDetails?: (ctx: ServerContext, includeInstructions: boolean) => object,
) {
  for (const tool of messageTools) {
    if (bound && bound.id !== 'main' && tool.name === 'write_goal') continue
    const { description, inputSchema } = tool
    if (tool.name === 'read_members' && leaderDetails) {
      mcp.registerTool(
        tool.name,
        {
          description:
            description +
            ' Main can inspect native bindings. Set includeInstructions to recover the current role instructions.',
          inputSchema: z.strictObject({ includeInstructions: z.boolean().optional() }),
        },
        ({ includeInstructions }, ctx) => {
          const seat = resolve(ctx)
          if (typeof seat === 'function') return seat(tool.name, {})
          const result = tool.call(seat, {})
          if (seat.id !== 'main') return memberOutput(seat, result)
          return output({ ...leaderDetails(ctx, !!includeInstructions), ...result })
        },
      )
      continue
    }
    mcp.registerTool(tool.name, { description, inputSchema }, async (args, ctx) => {
      const seat = resolve(ctx)
      if (typeof seat === 'function') return seat(tool.name, args)
      const result = tool.call(seat, args)
      if (tool.name === 'post_message') {
        if ('kind' in args && args.kind === 'progress') onProgress?.()
        // Let the queued Controller dispatch before reading the Leader's native actions.
        if (bindings) await Promise.resolve()
        return memberOutput(seat, { ...result, native: bindings?.(ctx) })
      }
      return memberOutput(seat, result)
    })
  }
}
function tools({ run, id }: Seat) {
  const mcp = new McpServer({ name: 'teamwork', version: '0.1.0' })
  boardTools(mcp, () => ({ run, id }), { run, id })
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
