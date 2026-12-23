import { randomUUID } from 'node:crypto'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { McpServer, type ServerContext } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import type { PlaybookRun, Role, FaultReason } from '@compforge/teamwork'
import { boardTools, type listenMcp, memberOutput, output } from '@compforge/teamwork-acp'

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
  private receiving = false
  private timer?: NodeJS.Timeout

  constructor(
    readonly id: string,
    readonly role: Role,
    private run: PlaybookRun,
    private requestChild: () => void,
  ) {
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

  release() {
    this.lost = true
    clearTimeout(this.timer)
  }

  revoke(reason: FaultReason) {
    if (this.lost) return
    this.release()
    if (!this.run.closed) this.run.fault(this.id, reason)
    this.batch?.done.reject(new Error('Native subagent ' + reason))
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
        // Let PlaybookRun drain the next queued batch before parking this member.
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
        this.run.received(this.id)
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
  run: PlaybookRun,
  leader: string,
  instructions: (id: string, role: Role) => string,
  requestChild: () => void,
  external: ReadonlyMap<string, string[]>,
) {
  const members = new Map<string, Inbox>()
  function inboxFor(id: string) {
    let inbox = members.get(id)
    if (!inbox) {
      const role = run.role(id)
      if (external.has(role.id)) throw new Error('Expected native member')
      inbox = new Inbox(id, role, run, requestChild)
      members.set(id, inbox)
    }
    return inbox
  }
  // A retired thread can rejoin only its own member with a new invitation.
  const claimed = new Set<string>()
  function releasable(status = run.status()) {
    const waiting = new Set(Object.values(status.questions ?? {}).map((q) => q.member))
    return status.members.flatMap(({ id, state }) => {
      const inbox = members.get(id)
      if (state !== 'idle' || !inbox?.parked || !inbox.thread || inbox.lost || waiting.has(id)) return []
      return [{ member: id, thread: inbox.thread }]
    })
  }
  function retire(inbox: Inbox, thread: string) {
    inbox.release()
    members.delete(inbox.id)
    run.released(inbox.id, thread)
  }
  function accept(socket: Socket) {
    const mcp = new McpServer({ name: 'teamwork-member', version: '0.20.0' })
    let bound: Inbox | undefined
    function member() {
      if (!bound || bound.lost || run.closed) throw new Error('No active membership')
      return bound
    }
    mcp.registerTool('playbook_join', { inputSchema: invite }, ({ invitation }, ctx) => {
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
        (claimed.has(id) && run.previousSession(inbox.id, 'codex') !== id) ||
        !run.canBindSession(inbox.id, 'codex', id)
      )
        throw new Error('Invalid or already claimed invitation')
      claimed.add(id)
      bound = inbox
      inbox.thread = id
      const resumed = run.previousSession(inbox.id, 'codex') === id
      run.bound(inbox.id, 'codex', id)
      // Codex can reclaim a parked child when another thread starts. A dispatched
      // batch still needs explicit recovery, even if it has not been picked up.
      socket.once('close', () => {
        if (inbox.lost || run.closed) return
        if (inbox.hasBatch) inbox.revoke('disconnected')
        else retire(inbox, id)
      })
      console.error('Teamwork joined', run.id, inbox.id)
      const prompt = instructions(inbox.id, inbox.role)
      return output({
        role: inbox.id,
        instructions:
          (resumed ? prompt : run.newSessionPrompt(inbox.id, prompt)) +
          (run.playbook.spec === '0.4'
            ? '\nDuring long work send_message with kind progress before 30 minutes without progress.'
            : '\nInvoke your declared write tools via playbook_call({name, input}).' +
              '\nDuring long work call playbook_progress with the received batch ID before 30 minutes without progress. Include text to share an update. Stop if rejected.') +
          '\nCall playbook_next now. Treat ending a role turn as reporting this batch via playbook_next with batch and result or failure. If blocked waiting for an answer, report the blocker as a result. Process any returned batch immediately. On idle or disconnection end the Codex turn, even if peers are working.',
      })
    })
    const seat = () => ({ run, id: member().id })
    boardTools(mcp, seat, undefined, () => member().watchWork())
    mcp.registerTool('playbook_ask', { inputSchema: ask }, ({ question }) =>
      memberOutput(seat(), { questionId: run.ask(member().id, question) }),
    )
    mcp.registerTool('playbook_next', { inputSchema: next }, async (args, ctx) =>
      memberOutput(seat(), await member().receive(args, ctx.mcpReq.signal)),
    )
    return mcp
  }
  function ticket(m: Inbox) {
    return basename(dirname(endpoint.path)) + '.' + m.key
  }
  return {
    accept,
    dispatch(id: string, input: string, batchId: string) {
      return inboxFor(id).dispatch(input, batchId)
    },
    releasable,
    /**
     * @spec Retire the exact parked child before Codex closes it. Keep the Board member and subscription routing.
     * @case id=release-race,desc=`work arrives after status`,expect=`refuse release and preserve the pending resume`
     * @link docs/sessions.md#releasing-an-idle-child
     */
    release(member: string, thread: string) {
      if (!releasable().some((m) => m.member === member && m.thread === thread))
        throw new Error('Expected a current releasable member and thread from playbook_status')
      retire(members.get(member)!, thread)
    },
    recover(role: string, faultId: string) {
      const inbox = members.get(role)
      if (!inbox?.lost) throw new Error('Recovery requires a faulted native member')
      run.recover(role, faultId)
      members.delete(role)
    },
    // Codex can address a child by thread ID or the task name supplied at spawn.
    boundRole(target: string) {
      for (const [role, m] of members)
        if (!m.lost && m.thread && (target === m.thread || target === m.taskName)) return role
    },
    bindings(status = run.status()) {
      // Subscriptions live on the Board. Only actual work needs a Codex turn.
      return status.members
        .filter((m) => m.id !== 'main' && !external.has(m.role) && (m.fault || m.running || m.queued))
        .map(({ id: role }) => {
          const m = inboxFor(role)
          if (m.lost) return { role, thread: m.thread, taskName: m.taskName, state: 'faulted' }
          if (!m.thread)
            return {
              role,
              invitation: ticket(m),
              resumeThread: run.previousSession(role, 'codex'),
              taskName: m.taskName,
              model: m.role.config.model,
            }
          return { role, thread: m.thread, state: m.parked ? 'idle' : 'joined' }
        })
    },
    async close() {
      for (const inbox of members.values()) inbox.revoke('disconnected')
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
  const children = new Map<string, { client: Client; socket: Socket; joined: boolean }>()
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
    'playbook_join',
    {
      description:
        'Join as the native Codex subagent assigned this invitation. Then call playbook_next.',
      inputSchema: invite,
    },
    async (args, ctx) => {
      const id = thread(ctx)
      if (children.has(id) || isLeader(id)) throw new Error('Thread already bound')
      const client = new Client({ name: 'teamwork-child', version: '0.20.0' })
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
          { name: 'playbook_join', arguments: args, _meta: { threadId: id } },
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
    'playbook_next',
    {
      description:
        'Member inbox. Fetch work, or report the previous batch with its ID and result or failure, then process any queued batch. Stop on idle even if peers are working.',
      inputSchema: next,
    },
    (args, ctx) => active(ctx)('playbook_next', args),
  )
  server.registerTool(
    'playbook_ask',
    {
      description: 'Ask the Leader a question. Yield the batch with playbook_next if blocked.',
      inputSchema: ask,
    },
    (args, ctx) => active(ctx)('playbook_ask', args),
  )
  return {
    has: (id: string) => children.has(id),
    forward,
    close() {
      for (const { socket } of children.values()) socket.destroy()
    },
  }
}
