import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer, type ServerContext } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import type { Seat, Access } from '@compforge/teamwork'

const str = z.string().min(1)
const opt = str.optional()
export function output(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] }
}
export function boardTools(mcp: McpServer, resolve: (ctx: ServerContext) => Seat, access?: Access) {
  if (!access || access.read.length) {
    mcp.registerTool(
      'board_list',
      {
        description: 'List readable channels and subscriptions.',
        inputSchema: z.object({}),
      },
      (_, ctx) => {
        const { run, id } = resolve(ctx)
        return output(run.board.list(id))
      },
    )
    mcp.registerTool(
      'board_read',
      {
        description: 'Read a shared channel or a specific thread.',
        inputSchema: z.object({ channel: str, thread: opt, after: opt }),
      },
      async ({ channel, thread, after }, ctx) => {
        const { run, id } = resolve(ctx)
        return output(await run.board.read(id, channel, thread, after))
      },
    )
    for (const enabled of [true, false]) {
      mcp.registerTool(
        enabled ? 'board_subscribe' : 'board_unsubscribe',
        {
          description: enabled ? 'Wake on channel.event.' : 'Stop subscribing to channel.event.',
          inputSchema: z.object({ topic: str }),
        },
        ({ topic }, ctx) => {
          const { run, id } = resolve(ctx)
          return output(run.board.subscribe(id, topic, enabled))
        },
      )
    }
  }
  if (!access || access.write.length) {
    mcp.registerTool(
      'board_post',
      {
        description: 'Publish to channel.event, optionally replying in a thread.',
        inputSchema: z.object({ topic: str, text: str, replyTo: opt }),
      },
      async ({ topic, text, replyTo }, ctx) => {
        const { run, id } = resolve(ctx)
        return output(await run.board.post(id, topic, text, replyTo))
      },
    )
  }
}
function tools({ run, id }: Seat) {
  const mcp = new McpServer({ name: 'teamwork', version: '0.1.0' })
  boardTools(mcp, () => ({ run, id }), run.role(id).board)
  mcp.registerTool(
    'team_ask',
    {
      description: 'Ask the Leader a question, then yield if blocked.',
      inputSchema: z.object({ question: str }),
    },
    ({ question }) => output({ questionId: run.ask(id, question) }),
  )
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
  const dir = await mkdtemp(join(tmpdir(), 'tw-'))
  const path = join(dir, 'mcp')
  const sockets = new Set<Socket>()
  let initialized = false
  const server = createServer((socket) => {
    const mcp = tools(seat)
    mcp.server.oninitialized = () => {
      initialized = true
    }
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
    return {
      get initialized() {
        return initialized
      },
      config: { name: 'teamwork', command: process.execPath, args: ['-e', relay, path], env: [] },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
