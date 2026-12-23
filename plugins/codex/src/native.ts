import { randomUUID } from 'node:crypto'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { Client as McpClient } from '@modelcontextprotocol/client'
import { McpServer, type ServerContext } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import {
  ExecutionUnconfirmed,
  type BoardBinding,
  type Role,
  type Member,
  type Client,
} from '@compforge/teamwork'
import { boardTools, type listenMcp, memberOutput, output } from '@compforge/teamwork-acp'

const text = z.string().trim().min(1)
const inboxSchema = z.strictObject({
  invitation: z
    .string()
    .regex(/^tw-[a-zA-Z0-9]{6}\.[a-f0-9-]{36}$/)
    .optional(),
  batch: text.optional(),
  result: text.optional(),
  failure: text.optional(),
})
type Report = z.infer<typeof inboxSchema>

const reportGuidance =
  'Share findings with the responsible members on the Board. Use result for completed work, even when checks fail or you request changes. Also use result when waiting for an answer. Use failure only when an execution error prevents completion.'

/** One dispatch is finished by its own batch ID, even if a member repeats a tool call. */
class Inbox {
  readonly key = randomUUID()
  readonly taskName: string
  readonly resumeThread?: string
  thread?: string
  socket?: Socket
  lost = false
  parked = false
  private batch?: { id: string; received?: boolean; input: string; done: PromiseWithResolvers<string> }
  private receiving = false
  private timer?: NodeJS.Timeout

  constructor(
    readonly id: string,
    readonly role: Role,
    private run: BoardBinding,
    private requestChild: () => void,
    private retire: () => void,
  ) {
    this.resumeThread = run.previousSession(id, 'codex')
    this.taskName = id.slice(0, 20).replace(/[-@]/g, '_') + '_' + randomUUID().slice(0, 8)
  }

  async dispatch(input: string, batchId: string) {
    const done = Promise.withResolvers<string>()
    this.batch = { id: batchId, input, done }
    this.timer = setTimeout(() => this.revoke('pickup-timeout'), 90_000)
    if (!this.thread || this.parked) this.requestChild()
    try {
      return await done.promise
    } finally {
      clearTimeout(this.timer)
      this.batch = undefined
    }
  }

  watchWork() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.revoke('stalled'), 1_800_000)
  }

  get hasBatch() {
    return !!this.batch
  }

  // @spec Revoke the ticket before settling. Only receipt makes a disconnect ambiguous.
  revoke(reason: 'pickup-timeout' | 'stalled' | 'disconnected') {
    if (this.lost) return
    this.lost = true
    this.socket?.destroy()
    clearTimeout(this.timer)
    if (!this.batch?.received) {
      this.retire()
      if (this.thread && !this.run.closed) this.run.released(this.id, this.thread)
      this.batch?.done.reject(
        new Error('Native subagent ' + reason + ' before pickup. Batch discarded.'),
      )
    } else {
      this.batch.done.reject(new ExecutionUnconfirmed(reason === 'stalled' ? 'stalled' : 'disconnected'))
    }
  }

  /**
   * @spec Only work for this member keeps its turn open after a report.
   * @case id=busy-peer,desc=`a reviewer keeps working`,expect=`a later post requests a resume for the parked developer`
   * @link docs/sessions.md#keeping-members-available
   */
  async receive(report: Report, signal: AbortSignal) {
    if (this.receiving) throw new Error('Already receiving work for this member')
    this.receiving = true
    try {
      signal.throwIfAborted()
      if (report.batch || report.result || report.failure) {
        const current = this.batch
        if (!current?.received || report.batch !== current.id || !!report.result === !!report.failure)
          throw new Error('Report the current batch with exactly one result or failure')
        if (report.failure) current.done.reject(new Error(report.failure))
        else current.done.resolve(report.result!)
        // Let BoardBinding drain the next queued batch before parking this member.
        await setImmediate()
      }
      if (this.run.closed || this.lost) throw new Error('Playbook exited or member disconnected')
      if (!this.batch) {
        this.parked = true
        return { idle: true }
      }
      // The report may have settled while the caller cancelled pickup of the next batch.
      if (signal.aborted) {
        this.parked = true
        this.requestChild()
        signal.throwIfAborted()
      }
      this.parked = false
      if (!this.batch.received) {
        this.run.received(this.id, this.batch.id)
        this.batch.received = true
        this.watchWork()
      }
      return { batch: this.batch.id, input: this.batch.input }
    } finally {
      this.receiving = false
    }
  }
}

/**
 * @spec A single-use invitation binds a child to one member for this activation only.
 * @case id=native-demand,desc=`first post matches a dormant role`,expect=`only that subscriber needs a child`
 * @case id=native-peer,desc=`reviewer requests changes`,expect=`the hint reaches the developer queue without a Leader call`
 * @link docs/sessions.md#codex-conversation-and-subagents
 */
export function nativeMembers(
  endpoint: Awaited<ReturnType<typeof listenMcp>>,
  run: BoardBinding,
  leader: string,
  instructions: (id: string, role: Role) => string,
  requestChild: () => void,
  claimed = new Map<string, string>(),
) {
  const members = new Map<string, Inbox>()
  // A retired thread can rejoin only its own member with a new invitation.

  function accept(socket: Socket) {
    const mcp = new McpServer({ name: 'teamwork-member', version: '0.20.0' })
    let bound: Inbox | undefined
    function member() {
      if (!bound || bound.lost || run.closed) throw new Error('No active membership')
      return bound
    }
    const seat = () => ({ run, id: member().id })
    mcp.registerTool('codex_inbox', { inputSchema: inboxSchema }, async (args, ctx) => {
      const { invitation, batch, result, failure } = args
      if (!invitation) return memberOutput(seat(), await member().receive(args, ctx.mcpReq.signal))
      if (batch || result || failure) throw new Error('Bind the invitation without a batch report')
      const id = ctx.mcpReq._meta?.threadId
      const inbox = [...members.values()].find((m) => invitation === ticket(m))
      if (
        !inbox ||
        bound ||
        inbox.thread ||
        inbox.lost ||
        run.closed ||
        typeof id !== 'string' ||
        !id ||
        id === leader ||
        (claimed.has(id) &&
          (inbox.resumeThread !== id || claimed.get(id) !== run.playbook.name + '/' + inbox.id)) ||
        !run.canBindSession(inbox.id, 'codex', id)
      )
        throw new Error('Invalid or already claimed invitation')
      claimed.set(id, run.playbook.name + '/' + inbox.id)
      bound = inbox
      inbox.thread = id
      inbox.socket = socket
      const resumed = inbox.resumeThread === id
      run.bound(inbox.id, 'codex', id)
      // Idle children can be reclaimed by Codex. A live batch must settle first.
      socket.once('close', () => inbox.revoke('disconnected'))
      console.error('Teamwork joined', run.id, inbox.id)
      const prompt = instructions(inbox.id, inbox.role)
      return output({
        role: inbox.id,
        instructions:
          (resumed ? prompt : run.newSessionPrompt(inbox.id, prompt)) +
          '\nDuring long work use post_message with kind progress before 30 minutes without progress.' +
          '\nCall codex_inbox with no arguments now to pick up work. Before ending your turn, report each batch via codex_inbox with its ID and exactly one of result or failure. ' +
          reportGuidance +
          ' Process any returned batch immediately. On idle or disconnection end the Codex turn, even if peers are working.',
      })
    })
    boardTools(mcp, run.playbook.name, seat, () => member().watchWork())
    return mcp
  }
  function ticket(m: Inbox) {
    return basename(dirname(endpoint.path)) + '.' + m.key
  }
  return {
    accept,
    createClient({ metadata: { id }, spec: { role } }: Member): Client {
      return {
        run({ input, batchId }) {
          let inbox = members.get(id)
          if (!inbox) {
            inbox = new Inbox(id, role, run, requestChild, () => members.delete(id))
            members.set(id, inbox)
          }
          return inbox.dispatch(input, batchId)
        },
        async close() {
          members.get(id)?.revoke('disconnected')
          members.delete(id)
        },
      }
    },
    // Codex can address a child by thread ID or the task name supplied at spawn.
    boundRole(target: string) {
      for (const [role, m] of members)
        if (!m.lost && m.thread && (target === m.thread || target === m.taskName)) return role
    },
    bindings() {
      // Reading the roster never creates a binding or chooses a session.
      return [...members.values()]
        .filter((m) => m.hasBatch || m.lost)
        .map((m) => {
          const role = m.id
          if (m.lost) return { role, thread: m.thread, taskName: m.taskName, state: 'faulted' }
          if (!m.thread)
            return {
              role,
              invitation: ticket(m),
              resumeThread: m.resumeThread,
              taskName: m.taskName,
              model: m.role.config.model,
            }
          return { role, thread: m.thread, state: m.parked ? 'idle' : 'joined' }
        })
    },
    async close() {
      await endpoint.close()
    },
  }
}

// Codex can launch a separate stdio plugin process for every child thread.
// A connection is bound once. Board calls carry neither a role nor a Playbook ID.
export function childTools(
  server: McpServer,
  thread: (ctx: ServerContext) => string,
  isLeader: (id: string) => boolean,
) {
  const children = new Map<string, { client: McpClient; socket: Socket; joined: boolean }>()
  function forward(ctx: ServerContext) {
    const child = children.get(thread(ctx))
    if (!child?.joined) return
    return (name: string, args: Record<string, unknown>) =>
      child.client.callTool({ name, arguments: args }, { signal: ctx.mcpReq.signal })
  }
  function active(ctx: ServerContext) {
    const call = forward(ctx)
    if (!call) throw new Error('Join a Playbook run as a member first')
    return call
  }
  server.registerTool(
    'codex_inbox',
    {
      description:
        'Private Codex member bridge. Bind once with invitation alone. Then fetch work without arguments or report a batch with its ID and exactly one of result or failure. ' +
        reportGuidance +
        ' Process the next batch or stop on idle even if peers are working.',
      inputSchema: inboxSchema,
    },
    async (args, ctx) => {
      if (!args.invitation) return active(ctx)('codex_inbox', args)
      const id = thread(ctx)
      if (children.has(id) || isLeader(id)) throw new Error('Thread already bound')
      const client = new McpClient({ name: 'teamwork-child', version: '0.20.0' })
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
          { name: 'codex_inbox', arguments: args, _meta: { threadId: id } },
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
  return {
    has: (id: string) => children.has(id),
    forward,
    close() {
      for (const { socket } of children.values()) socket.destroy()
    },
  }
}
