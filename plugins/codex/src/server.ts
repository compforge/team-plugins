// Initialize Zod before the bundled MCP SDK evaluates its schemas.
import { z } from 'zod'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { McpServer, type ServerContext } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import {
  PlaybookRun,
  journal,
  listBoards,
  discover,
  guidance,
  delegationDisabled,
  loadPlaybook,
  type Host,
  type Role,
  type Playbook,
} from '@compforge/teamwork'
import {
  resolveHarnesses,
  memberSessions,
  boardTools,
  listenMcp,
  diagnostic,
  output,
  batchPrompt,
} from '@compforge/teamwork-acp'

import { observeLeader } from './observe.js'
import { childTools, nativeMembers } from './native.js'

const server = new McpServer({ name: 'teamwork-leader', version: '0.20.0' })
const sessions = memberSessions((error) => console.error('Teamwork ACP', error))
const leaders = new Map<string, Activation>()
const children = childTools(server, thread, (id) => leaders.has(id))
let stopping = false

// One MCP server may see multiple conversations. Identity comes from Codex, never tool arguments.
function thread(ctx: ServerContext) {
  const id = ctx.mcpReq._meta?.threadId
  if (typeof id !== 'string' || !id) throw new Error('Teamwork requires Codex MCP threadId metadata')
  return id
}

function active(ctx: ServerContext) {
  const seat = leaders.get(thread(ctx))
  if (!seat) throw new Error('No active Playbook for this thread. Use playbook_activate first.')
  return seat
}

function skills(role: Role) {
  return role.skills.length
    ? 'Check your own skill catalog for ' + role.skills.join(', ') + '. Report unavailable skills.'
    : ''
}

const readInstructions =
  'Read the full instructions before choosing tasks or roles. If clipped, display the decoded instructions field alone in consecutive chunks from the saved result.'

class Activation {
  readonly run: PlaybookRun
  native?: ReturnType<typeof nativeMembers>
  stopHooks?: () => void
  private notices: string[] = []
  private heartbeat?: string
  private childRequested = false
  private lastWait?: ReturnType<Activation['status']>
  private wake?: () => void

  private readonly history: ReturnType<typeof journal>
  constructor(
    threadId: string,
    playbook: Playbook,
    goal: string,
    cwd: string,
    readonly commands: Map<string, string[]>,
  ) {
    this.history = journal('codex', threadId)
    const host: Host = {
      cwd,
      observe: this.history.record,
      run: async (role, input, signal, batchId, memberId) => {
        const command = commands.get(role.id)
        if (!command) return this.native!.dispatch(memberId, input, batchId)
        const instructions =
          guidance({ run, id: memberId }, skills(role)) +
          '\nUse only the assigned teamwork MCP connection for collaboration. Do not create another Playbook. Report denied permissions or missing tools.'
        try {
          return await sessions.dispatch(
            run,
            memberId,
            command,
            cwd,
            run.playbook.spec === '0.4' ? input : batchPrompt(batchId, input),
            instructions,
            signal,
          )
        } catch (error) {
          throw new Error(diagnostic(error), { cause: error })
        }
      },
      notify: (text, kind) => {
        if (kind === 'heartbeat') this.heartbeat = text
        else this.notices.push(text)
        this.wake?.()
      },
      log(event, detail) {
        console.error('Teamwork', run.id, event, detail)
      },
    }
    const run = new PlaybookRun(playbook, goal, host, { harness: 'codex', session: threadId })
    this.run = run
  }

  /** @spec Recover guidance for the current role, including temporary coverage, without reactivating. */
  instructions() {
    const instructions = guidance(
      { run: this.run, id: 'main' },
      skills(this.run.role('main')),
      (this.native
        ? 'Use the model on each new invitation when spawning. Omit the model override to inherit the Leader model when unspecified. If unsupported report the blocker. Delegate specialist tasks to the roles needed for this request. Check native bindings after delegation, answers and playbook_wait. For an invitation with resumeThread, first use followup_task targeting that exact Codex thread with the new invitation to rejoin (or resume_agent then send_input). If unavailable before delivery, spawn one fresh-context child instead. For other invitations spawn once. Use taskName as task_name when spawning. Send only that role its invitation to call playbook_join then playbook_next. Resume only native idle bindings with playbook_next. If Codex needs a slot, use playbook_release on a releasable member and thread from playbook_status before closing that child. For a faulted member stop its old child and check side effects before playbook_recover. Never replay failed work automatically. '
        : '') +
        (this.run.playbook.spec === '0.4'
          ? 'Inspect native bindings after send_message. '
          : 'Invoke your declared write tools via playbook_call({name, input}). ') +
        'For required work call playbook_wait without arguments (45 seconds). Repeat on timeout while busy. Avoid short polling. Once advisory work is running, report it as pending and continue the conversation. Use playbook_wait with seconds 0 only on a new turn or a member update to collect notices without blocking. Ending your turn stops automatic delivery to you.',
    )
    return readInstructions + '\n\n' + instructions
  }

  requestChild() {
    this.childRequested = true
    this.wake?.()
  }

  status() {
    const status = this.run.status()
    return {
      ...status,
      native: this.native?.bindings(status),
      releasable: this.native?.releasable(status),
    }
  }

  /**
   * @spec Only a live wait consumes notices. Unchanged replies retain pending actions.
   * @case id=parked-resume,desc=`a subscriber wakes before the next wait`,expect=`return its binding immediately`
   * @link docs/architecture.md#codex-leader
   */
  async wait(signal: AbortSignal, seconds: number) {
    if (this.wake) throw new Error('A playbook_wait call is already pending for this Playbook')
    let current = this.status()
    if (
      seconds > 0 &&
      !this.notices.length &&
      !(this.heartbeat && this.run.mainReminderDue) &&
      !(this.childRequested && current.native?.some((m) => 'invitation' in m || m.state === 'idle')) &&
      !Object.keys(current.questions ?? {}).length &&
      this.run.busy
    ) {
      const ready = Promise.withResolvers<void>()
      const wake = () => ready.resolve()
      this.wake = wake
      const timer = setTimeout(ready.resolve, seconds * 1000)
      signal.addEventListener('abort', wake, { once: true })
      try {
        signal.throwIfAborted()
        await ready.promise
        current = this.status()
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', wake)
        this.wake = undefined
      }
    }
    signal.throwIfAborted()
    if (this.run.closed) throw new Error('Playbook exited')
    const busy = this.run.busy
    this.childRequested = false
    const notices = this.notices.splice(0)
    if (this.heartbeat && this.run.mainReminderDue) notices.push(this.heartbeat)
    this.heartbeat = undefined
    if (!notices.length && isDeepStrictEqual(this.lastWait, current)) {
      const { activation, native, questions, loops } = current
      return {
        activation,
        busy,
        unchanged: true,
        notices,
        questions,
        loops,
        native: native?.filter((m) => m.state !== 'joined'),
      }
    }
    this.lastWait = current
    return { ...current, busy, notices }
  }

  async close(reason: string) {
    this.stopHooks?.()
    this.run.close(reason)
    this.wake?.()
    await this.native?.close()
    await sessions.release(this.run)
    await this.history.flush()
    console.error('Teamwork closed', this.run.id)
  }
}

const str = z.string().trim().min(1)
const cwd = str.refine(isAbsolute, 'Pass the absolute working directory of the current Codex project')
server.registerTool(
  'playbook_list',
  {
    description:
      'List Playbooks for the absolute working directory and saved Board names for this Main thread.',
    inputSchema: z.object({ cwd }),
    annotations: { readOnlyHint: true },
  },
  async ({ cwd }, ctx) =>
    output({
      ...(await discover(cwd)),
      boards: listBoards('codex', thread(ctx)).map((b) => b.playbook),
    }),
)

server.registerTool(
  'playbook_activate',
  {
    description:
      'Become Leader and open this Playbook’s Board for the current thread. Use the current absolute project cwd and a goal safe to share with members. ' +
      readInstructions,
    inputSchema: z.strictObject({ cwd, name: str, goal: str }),
  },
  async (args, ctx) => {
    const id = thread(ctx)
    const directory = await realpath(args.cwd)
    if (!(await stat(directory)).isDirectory()) throw new Error('Expected a project directory')
    const catalog = await discover(directory)
    const entry = catalog.entries.find((e) => e.name === args.name)
    if (!entry) throw new Error('Playbook unavailable. See playbook_list.')
    const playbook = await loadPlaybook(entry)
    const commands = await resolveHarnesses(playbook, 'codex')
    const nativeCount = [...playbook.roles.values()].filter(
      (role) => !delegationDisabled(playbook, role) && !commands.has(role.id),
    ).length
    // Prepare the socket before PlaybookRun records a durable goal. Another binding can win meanwhile.
    let seat: Activation
    const endpoint = nativeCount ? await listenMcp((socket) => seat.native!.accept(socket)) : undefined
    try {
      ctx.mcpReq.signal.throwIfAborted()
      if (stopping) throw new Error('Teamwork is shutting down')
      if (leaders.has(id) || children.has(id))
        throw new Error('Exit the active Playbook before switching')
      seat = new Activation(id, playbook, args.goal, directory, commands)
      if (endpoint)
        seat.native = nativeMembers(
          endpoint,
          seat.run,
          id,
          (id, role) => guidance({ run: seat.run, id }, skills(role)),
          () => seat.requestChild(),
          commands,
        )
    } catch (error) {
      await endpoint?.close()
      throw error
    }
    leaders.set(id, seat)
    try {
      seat.stopHooks = await observeLeader(id, seat.run, (target) => seat.native?.boundRole(target))
      if (seat.run.closed) seat.stopHooks?.()
    } catch (error) {
      console.error('Teamwork hook observation unavailable', seat.run.id, String(error))
    }
    console.error(
      'Teamwork activated',
      playbook.name,
      seat.run.id,
      'ACP roles',
      commands.size,
      'native roles',
      nativeCount,
    )
    return output({
      activation: seat.run.id,
      playbook: playbook.name,
      instructions: seat.instructions(),
      warnings: playbook.warnings,
      native: seat.native?.bindings(),
    })
  },
)

server.registerTool(
  'playbook_cover',
  {
    description:
      'Main only. Cover a role temporarily only when delegation is unavailable. Give a brief non-sensitive reason for Board history. Restore leader without a reason.',
    inputSchema: z.strictObject({ role: str, reason: str.optional() }),
  },
  ({ role, reason }, ctx) => {
    const seat = active(ctx)
    seat.run.cover(role, reason)
    return output({ role, instructions: seat.instructions() })
  },
)
server.registerTool(
  'playbook_delegate',
  {
    description:
      'Spec 0.3 only. Reuse a suitable member by role and name, queuing work if busy. Choose a new name only for independent work within maxMembers.',
    inputSchema: z.strictObject({ role: str, name: str, task: str }),
  },
  ({ role, name, task }, ctx) => {
    const seat = active(ctx)
    const queued = seat.run.delegate(role, task, name)
    return output({ queued, native: seat.native?.bindings() })
  },
)
server.registerTool(
  'playbook_answer',
  {
    description: 'Spec 0.3 only. Send the answer to the member who asked the question.',
    inputSchema: z.object({ questionId: str, answer: str }),
  },
  ({ questionId, answer }, ctx) => {
    const seat = active(ctx)
    seat.run.answer(questionId, answer)
    return output({ answered: questionId, native: seat.native?.bindings() })
  },
)
server.registerTool(
  'playbook_release',
  {
    description:
      'Leader only. When Codex needs a slot, copy a releasable member and thread from playbook_status. Close that child in Codex only after success. Board membership and subscriptions persist.',
    inputSchema: z.strictObject({ member: str, thread: str }),
  },
  ({ member, thread }, ctx) => {
    const { native } = active(ctx)
    if (!native) throw new Error('No native members')
    native.release(member, thread)
    return output({ released: member, thread })
  },
)
server.registerTool(
  'playbook_recover',
  {
    description:
      'Leader only. After stopping the old child and checking side effects, release one faulted native member by full ID (role or role@name). Only queued work continues. Use the current members[].fault.id from playbook_status.',
    inputSchema: z.strictObject({
      member: str,
      faultId: str,
      childStopped: z.literal(true),
      effectsChecked: z.literal(true),
    }),
  },
  ({ member, faultId }, ctx) => {
    const seat = active(ctx)
    if (!seat.native) throw new Error('No native members')
    seat.native.recover(member, faultId)
    return output(seat.status())
  },
)
server.registerTool(
  'playbook_resolve_loop',
  {
    description:
      'Leader only. Resume or stop one held subscription chain by its ID from playbook_status.loops.',
    inputSchema: z.strictObject({ id: str, action: z.enum(['resume', 'stop']) }),
  },
  ({ id, action }, ctx) => {
    const seat = active(ctx)
    seat.run.resolveLoop(id, action)
    return output(seat.status())
  },
)
server.registerTool(
  'playbook_status',
  {
    description:
      'Inspect assignments, questions, held loops, results, native bindings and releasable idle children. Set includeInstructions to recover the current role’s full instructions after context loss.',
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ includeInstructions: z.boolean().optional() }),
  },
  ({ includeInstructions }, ctx) => {
    const seat = active(ctx)
    return output({
      instructions: includeInstructions ? seat.instructions() : undefined,
      ...seat.status(),
    })
  },
)

server.registerTool(
  'playbook_wait',
  {
    description:
      'Wait for required work with no arguments (45 seconds). Handle notices, invitations, idle bindings, questions and loops. Repeat on timeout while busy. Unchanged replies omit member details. Use seconds 0 only on a new turn or member update.',
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ seconds: z.number().int().min(0).max(45).optional() }),
  },
  async ({ seconds }, ctx) => output(await active(ctx).wait(ctx.mcpReq.signal, seconds ?? 45)),
)

server.registerTool(
  'playbook_exit',
  {
    description:
      'End the activation and keep the Board for later use. Close any native subagents you started using Codex tools.',
    inputSchema: z.object({}),
  },
  async (_, ctx) => {
    const seat = active(ctx)
    leaders.delete(thread(ctx))
    await seat.close('exit')
    return output({ closed: seat.run.id })
  },
)
function legacyGoals(ctx: ServerContext) {
  const { run } = active(ctx)
  if (run.playbook.spec === '0.4') throw new Error('Use write_goal')
  return run.board
}
server.registerTool(
  'board_add_goal',
  {
    description:
      'Spec 0.3 Leader only. Append one shared goal without changing earlier entries or waking members.',
    inputSchema: z.strictObject({ text: str }),
  },
  ({ text }, ctx) => output(legacyGoals(ctx).addGoal('main', text)),
)
server.registerTool(
  'board_complete_goal',
  {
    description:
      'Spec 0.3 Leader only. Remove one finished goal. Copy its text and createdAt from board_goals.',
    inputSchema: z.strictObject({ text: str, createdAt: str }),
  },
  (goal, ctx) => output(legacyGoals(ctx).completeGoal('main', goal)),
)
boardTools(
  server,
  (ctx) => children.forward(ctx) ?? { run: active(ctx).run, id: 'main' },
  undefined,
  undefined,
  (ctx) => active(ctx).native?.bindings(),
)

async function shutdown() {
  if (stopping) return
  stopping = true
  children.close()
  const pending = Array.from(leaders.values(), (seat) => seat.close('shutdown'))
  leaders.clear()
  await Promise.all(pending)
  await server.close()
}
process.stdin.once('end', shutdown)
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
await server.connect(new StdioServerTransport())
