import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer, type ServerContext, type CallToolResult } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { messageTools } from './messages.js'
import { z } from 'zod'
import type { Seat } from '@compforge/teamwork'

const str = z.string().min(1)
const opt = str.optional()
export function output(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] }
}
/** @spec Claim updates only after a member tool succeeds on its own connection. */
export function memberOutput({ run, id }: Seat, value: object) {
  if (id === 'main') return output(value)
  return output({ ...value, updates: run.takeUpdates(id), reminder: run.takeReminder(id) })
}
type Forward = (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>
export const boardPageHelp =
  'Return the latest matching previews (default 20, limit 1–50), oldest first. Filter by sender (member ID), role at publication, topic or kind. Reuse filters with before for older or after for newer posts, never both. Use board_read for full input.'

export function boardTools(
  mcp: McpServer,
  resolve: (ctx: ServerContext) => Seat | Forward,
  bound?: Seat,
  onProgress?: () => void,
  bindings?: (ctx: ServerContext) => unknown,
) {
  if (!bound || bound.run.playbook.spec === '0.4') {
    for (const tool of messageTools) {
      if (bound && bound.id !== 'main' && tool.name === 'write_goal') continue
      const { description, inputSchema } = tool
      mcp.registerTool(tool.name, { description, inputSchema }, (args, ctx) => {
        const seat = resolve(ctx)
        if (typeof seat === 'function') return seat(tool.name, args)
        const result = tool.call(seat, args)
        if (tool.name === 'send_message') {
          if ('kind' in args && args.kind === 'progress') onProgress?.()
          return memberOutput(seat, { ...result, native: bindings?.(ctx) })
        }
        return memberOutput(seat, result)
      })
    }
    if (bound) return
  }
  // Draft 0.3 compatibility. The same tool schemas serve local roles and native children connected to a Playbook over MCP.
  function call(
    ctx: ServerContext,
    name: string,
    args: Record<string, unknown>,
    local: (seat: Seat) => object,
  ) {
    const seat = resolve(ctx)
    if (typeof seat === 'function') return seat(name, args)
    if (seat.run.playbook.spec === '0.4')
      throw new Error(
        'Spec 0.4 uses send_message, read_messages, read_goals, write_goal and read_members',
      )
    return memberOutput(seat, local(seat))
  }
  mcp.registerTool(
    'playbook_progress',
    {
      description:
        'Share a short Board update without waking subscribers. Members must pass their current batch and can omit text for liveness only. The Leader supplies text without a batch.',
      inputSchema: z.strictObject({ batch: opt, text: opt }),
    },
    (args, ctx) =>
      call(ctx, 'playbook_progress', args, ({ run, id }) => {
        const post = run.progress(id, args.batch, args.text)
        onProgress?.()
        return { batch: args.batch, post }
      }),
  )
  mcp.registerTool(
    'board_members',
    { description: 'List members who have joined this Board.', inputSchema: z.strictObject({}) },
    (args, ctx) =>
      call(ctx, 'board_members', args, ({ run, id }) => ({ members: run.board.members(id) })),
  )
  mcp.registerTool(
    'board_goals',
    {
      description: 'Read open goals in creation order. Several can apply at once.',
      inputSchema: z.strictObject({}),
    },
    (args, ctx) => call(ctx, 'board_goals', args, ({ run, id }) => ({ goals: run.board.goals(id) })),
  )
  mcp.registerTool(
    'board_history',
    {
      description:
        'Read Board operations in order across activations. Pass next as after for another page.',
      inputSchema: z.strictObject({ after: z.number().int().nonnegative().optional() }),
    },
    (args, ctx) => call(ctx, 'board_history', args, ({ run, id }) => run.history(id, args.after)),
  )
  const filters = {
    sender: opt,
    role: opt,
    topic: opt,
    kind: z.enum(['progress', 'collaboration']).optional(),
    before: opt,
    after: opt,
    limit: z.number().int().min(1).max(50).optional(),
  }
  mcp.registerTool(
    'board_list',
    {
      description: 'List Board topics and subscriptions. ' + boardPageHelp,
      inputSchema: z.strictObject(filters),
    },
    (args, ctx) => call(ctx, 'board_list', args, ({ run, id }) => run.board.list(id, args)),
  )
  mcp.registerTool(
    'board_search',
    {
      description: 'Search full Board posts by case-insensitive substring. ' + boardPageHelp,
      inputSchema: z.strictObject({ ...filters, query: str }),
    },
    (args, ctx) => call(ctx, 'board_search', args, ({ run, id }) => run.board.list(id, args)),
  )
  mcp.registerTool(
    'board_read',
    { description: 'Read the original post by ID.', inputSchema: z.object({ id: str }) },
    (args, ctx) => call(ctx, 'board_read', args, ({ run, id }) => run.board.read(id, args.id)),
  )
  if (bound) {
    const { run, id } = bound
    for (const tool of run.role(id).writers.values()) {
      // Standard Schema exposes the original JSON Schema. The Board validates every call.
      const inputSchema = {
        '~standard': {
          version: 1 as const,
          vendor: 'teamwork',
          validate: (value: unknown) => ({ value }),
          jsonSchema: { input: () => tool.input, output: () => tool.input },
        },
      }
      mcp.registerTool(tool.name, { description: tool.description, inputSchema }, (args) =>
        memberOutput(bound, run.board.publish(id, tool.name, args)),
      )
    }
  } else {
    // Codex shares a static MCP catalog across threads. Resolve the writer on the bound seat.
    mcp.registerTool(
      'playbook_call',
      {
        description: 'Invoke one named write tool from your role instructions with its declared input.',
        inputSchema: z.strictObject({ name: str, input: z.record(z.string(), z.unknown()) }),
      },
      (args, ctx) =>
        call(ctx, 'playbook_call', args, ({ run, id }) => run.board.publish(id, args.name, args.input)),
    )
  }
}
function tools({ run, id }: Seat) {
  const mcp = new McpServer({ name: 'teamwork', version: '0.1.0' })
  boardTools(mcp, () => ({ run, id }), { run, id })
  if (run.playbook.spec === '0.4') return mcp
  mcp.registerTool(
    'playbook_ask',
    {
      description: 'Ask the Leader a question, then yield if blocked.',
      inputSchema: z.object({ question: str }),
    },
    ({ question }) => memberOutput({ run, id }, { questionId: run.ask(id, question) }),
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
