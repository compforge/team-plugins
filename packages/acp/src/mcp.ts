import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer, type ServerContext, type CallToolResult } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import type { Seat, Access } from '@compforge/teamwork'

const str = z.string().min(1)
const opt = str.optional()
export function output(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] }
}
type Forward = (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>
export function boardTools(
  mcp: McpServer,
  resolve: (ctx: ServerContext) => Seat | Forward,
  access?: Access,
) {
  // The same tool schemas serve local roles and native children connected to a Team over MCP.
  async function call(
    ctx: ServerContext,
    name: string,
    args: Record<string, unknown>,
    local: (seat: Seat) => unknown,
  ) {
    const seat = resolve(ctx)
    return typeof seat === 'function' ? seat(name, args) : output(await local(seat))
  }
  if (!access || access.read.length) {
    mcp.registerTool(
      'board_list',
      {
        description: 'List readable channels and subscriptions.',
        inputSchema: z.object({}),
      },
      (args, ctx) => call(ctx, 'board_list', args, ({ run, id }) => run.board.list(id)),
    )
    mcp.registerTool(
      'board_read',
      {
        description: 'Read a shared channel or a specific thread.',
        inputSchema: z.object({ channel: str, thread: opt, after: opt }),
      },
      (args, ctx) =>
        call(ctx, 'board_read', args, ({ run, id }) =>
          run.board.read(id, args.channel, args.thread, args.after),
        ),
    )
    for (const enabled of [true, false]) {
      mcp.registerTool(
        enabled ? 'board_subscribe' : 'board_unsubscribe',
        {
          description: enabled ? 'Wake on channel.event.' : 'Stop subscribing to channel.event.',
          inputSchema: z.object({ topic: str }),
        },
        (args, ctx) =>
          call(ctx, enabled ? 'board_subscribe' : 'board_unsubscribe', args, ({ run, id }) =>
            run.board.subscribe(id, args.topic, enabled),
          ),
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
      (args, ctx) =>
        call(ctx, 'board_post', args, ({ run, id }) =>
          run.board.post(id, args.topic, args.text, args.replyTo),
        ),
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
