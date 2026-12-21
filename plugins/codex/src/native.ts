import { randomUUID } from 'node:crypto'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { McpServer, type ServerContext } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import type { TeamRun, Role } from '@compforge/teamwork'
import { boardTools, listenMcp, output } from '@compforge/teamwork-acp'

const text = z.string().trim().min(1)
const invite = z.object({ invitation: z.string().regex(/^tw-[a-zA-Z0-9]{6}\.[a-f0-9-]{36}$/) })
const ask = z.object({ question: text })
const next = z.object({
  batch: text.optional(),
  result: text.optional(),
  failure: text.optional(),
})
type Report = z.infer<typeof next>

/** One dispatch is finished by its own batch ID, even if a member repeats a tool call. */
class Inbox {
  readonly key = randomUUID()
  readonly taskName: string
  thread?: string
  lost = false
  parked = false
  private batch?: { id: string; received?: boolean; input: string; done: PromiseWithResolvers<string> }
  private wake?: () => void

  constructor(readonly role: Role) {
    this.taskName = role.id.slice(0, 20).replaceAll('-', '_') + '_' + randomUUID().slice(0, 8)
  }

  async dispatch(input: string, batchId: string) {
    if (this.lost)
      throw new Error('Native subagent disconnected. Check its work before restarting the Team.')
    const done = Promise.withResolvers<string>()
    this.batch = { id: batchId, input, done }
    const timer = setTimeout(
      () => done.reject(new Error('Native subagent did not report its result in time')),
      1_800_000,
    )
    const admission = setTimeout(() => {
      if (!this.thread || this.parked)
        done.reject(new Error('Native subagent did not join or resume. Check the child in Codex.'))
    }, 90_000)
    this.wake?.()
    try {
      return await done.promise
    } finally {
      clearTimeout(timer)
      clearTimeout(admission)
      this.batch = undefined
    }
  }

  drain() {
    this.wake?.()
  }

  disconnect() {
    this.lost = true
    this.batch?.done.reject(new Error('Native subagent disconnected'))
    this.wake?.()
  }

  async receive(run: TeamRun, report: Report, signal: AbortSignal, settled: () => void) {
    if (this.wake) throw new Error('Already waiting for this member')
    const ready = Promise.withResolvers<void>()
    this.wake = () => ready.resolve()
    const timer = setTimeout(this.wake, 40000)
    signal.addEventListener('abort', this.wake, { once: true })
    try {
      signal.throwIfAborted()
      if (report.batch || report.result || report.failure) {
        const current = this.batch
        if (!current || report.batch !== current.id || !!report.result === !!report.failure)
          throw new Error('Report the current batch with exactly one result or failure')
        if (report.failure) current.done.reject(new Error(report.failure))
        else current.done.resolve(report.result!)
        // Let TeamRun drain the next queued batch before deciding whether to wait.
        await setImmediate()
        settled()
      }
      this.parked = false
      if (!this.batch) await ready.promise
      signal.throwIfAborted()
      if (run.closed || this.lost) throw new Error('Team exited or member disconnected')
      if (this.batch) {
        if (!this.batch.received) run.received(this.role.id)
        this.batch.received = true
        return { batch: this.batch.id, input: this.batch.input }
      }
      const status = run.status()
      this.parked = status.paused || !status.members.some((m) => m.running || m.queued)
      return this.parked ? { idle: true } : { wait: true }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', this.wake)
      this.wake = undefined
    }
  }
}

/**
 * @spec Each activation shares one Board. A single-use invitation binds a child connection to one role.
 * @case id=native-demand,desc=`first post matches a dormant role`,expect=`only that subscriber needs a child`
 * @case id=native-peer,desc=`reviewer requests changes`,expect=`developer receives the hint without a Leader call`
 * @link docs/sessions.md#codex-conversation-and-subagents
 */
export async function nativeMembers(
  run: TeamRun,
  leader: string,
  instructions: (role: Role) => string,
  requestChild: () => void,
  external: ReadonlyMap<string, string[]>,
) {
  const members = new Map(
    Array.from(
      [...run.team.members].filter(([id]) => !external.has(id)),
      ([id, role]) => [id, new Inbox(role)],
    ),
  )
  function settled() {
    const status = run.status()
    if (!status.members.some((m) => m.running || m.queued) && !Object.keys(status.questions).length)
      for (const inbox of members.values()) inbox.drain()
  }
  const endpoint = await listenMcp((socket) => {
    const mcp = new McpServer({ name: 'teamwork-member', version: '0.6.0' })
    let bound: Inbox | undefined
    function member() {
      if (!bound || bound.lost || run.closed) throw new Error('No active membership')
      return bound
    }
    mcp.registerTool('team_join', { inputSchema: invite }, ({ invitation }, ctx) => {
      const id = ctx.mcpReq._meta?.threadId
      const inbox = [...members.values()].find((m) => invitation === ticket(m))
      if (
        !inbox ||
        bound ||
        inbox.thread ||
        run.closed ||
        typeof id !== 'string' ||
        !id ||
        id === leader ||
        [...members.values()].some((m) => m.thread === id)
      )
        throw new Error('Invalid or already claimed invitation')
      bound = inbox
      inbox.thread = id
      run.bound(inbox.role.id, 'codex', id)
      socket.once('close', () => inbox.disconnect())
      console.error('Teamwork joined', run.id, inbox.role.id)
      return output({
        role: inbox.role.id,
        instructions:
          instructions(inbox.role) +
          '\nInvoke your declared write tools via team_call({name, input}).' +
          '\nCall team_next now. Treat ending a role turn as reporting this batch via team_next with batch and result or failure. After team_ask report the blocker as a result. Repeat on wait. End the Codex turn on idle or disconnection.',
      })
    })
    boardTools(mcp, () => ({ run, id: member().role.id }))
    mcp.registerTool('team_ask', { inputSchema: ask }, ({ question }) =>
      output({ questionId: run.ask(member().role.id, question) }),
    )
    mcp.registerTool('team_next', { inputSchema: next }, async (args, ctx) =>
      output(await member().receive(run, args, ctx.mcpReq.signal, settled)),
    )
    return mcp
  })
  function ticket(m: Inbox) {
    return basename(dirname(endpoint.path)) + '.' + m.key
  }
  return {
    dispatch(role: Role, input: string, batchId: string) {
      const inbox = members.get(role.id)!
      if (!inbox.lost && (!inbox.thread || inbox.parked)) requestChild()
      return inbox.dispatch(input, batchId)
    },
    // Codex can address a child by thread ID or the task name supplied at spawn.
    boundRole(target: string) {
      for (const [role, m] of members)
        if (m.thread && (target === m.thread || target === m.taskName)) return role
    },
    bindings() {
      // Subscriptions live on the Board. Only actual work needs a Codex turn.
      const pending = new Set(
        run
          .status()
          .members.filter((m) => m.running || m.queued)
          .map((m) => m.id),
      )
      return [...members]
        .filter(([role]) => pending.has(role))
        .map(([role, m]) => ({
          role,
          ...(!m.thread
            ? { invitation: ticket(m), taskName: m.taskName, model: m.role.config.model }
            : { thread: m.thread, state: m.lost ? 'disconnected' : m.parked ? 'idle' : 'joined' }),
        }))
    },
    async close() {
      for (const inbox of members.values()) inbox.disconnect()
      await endpoint.close()
    },
  }
}

// Codex can launch a separate stdio plugin process for every child thread.
// A connection is bound once. Board calls carry neither a role nor a Team ID.
export function childTools(
  server: McpServer,
  thread: (ctx: ServerContext) => string,
  isLeader: (id: string) => boolean,
) {
  const children = new Map<string, { client: Client; socket: Socket; joined: boolean }>()
  function forward(ctx: ServerContext) {
    const child = children.get(thread(ctx))
    if (!child?.joined) return
    return (name: string, args: Record<string, unknown>) =>
      child.client.callTool({ name, arguments: args }, { signal: ctx.mcpReq.signal })
  }
  function active(ctx: ServerContext) {
    const call = forward(ctx)
    if (!call) throw new Error('Join a Team as a member first')
    return call
  }
  server.registerTool(
    'team_join',
    {
      description: 'Join as the native Codex subagent assigned this invitation. Then call team_next.',
      inputSchema: invite,
    },
    async (args, ctx) => {
      const id = thread(ctx)
      if (children.has(id) || isLeader(id)) throw new Error('Thread already bound')
      const client = new Client({ name: 'teamwork-child', version: '0.6.0' })
      const socket = connect(join(tmpdir(), args.invitation.split('.')[0]!, 'mcp'))
      const child = { client, socket, joined: false }
      children.set(id, child)
      socket.once('close', () => {
        if (children.get(id) === child) children.delete(id)
        void client.close().catch(() => {})
      })
      try {
        await client.connect(new StdioServerTransport(socket, socket))
        const result = await client.callTool(
          { name: 'team_join', arguments: args, _meta: { threadId: id } },
          { signal: ctx.mcpReq.signal },
        )
        if (result.isError) socket.destroy()
        else child.joined = true
        return result
      } catch (error) {
        socket.destroy()
        throw error
      }
    },
  )
  server.registerTool(
    'team_next',
    {
      description:
        'Member inbox. Fetch work, or report the previous batch with its ID and result or failure, then wait. Repeat on wait. Stop on idle.',
      inputSchema: next,
    },
    (args, ctx) => active(ctx)('team_next', args),
  )
  server.registerTool(
    'team_ask',
    { description: 'Member question for the Leader. Yield the batch with team_next.', inputSchema: ask },
    (args, ctx) => active(ctx)('team_ask', args),
  )
  return {
    has: (id: string) => children.has(id),
    forward,
    close() {
      for (const { socket } of children.values()) socket.destroy()
    },
  }
}
