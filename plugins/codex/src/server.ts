// Initialize Zod before the bundled MCP SDK evaluates its schemas.
import { z } from 'zod'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { McpServer, type ServerContext } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import {
  ExecutionUnconfirmed,
  PlaybookRun,
  RunnerRegistry,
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
  registerAcpRunners,
  memberSessions,
  boardTools,
  listenMcp,
  diagnostic,
  output,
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
  private wake?: () => void

  private readonly history: ReturnType<typeof journal>
  constructor(
    threadId: string,
    playbook: Playbook,
    goal: string,
    cwd: string,
    commands: Map<string, string[]>,
  ) {
    this.history = journal('codex', threadId)
    const host: Host = {
      cwd,
      observe: this.history.record,
      runners: new RunnerRegistry((member) => this.native!.createRunner(member)),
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
    registerAcpRunners(
      host.runners,
      commands,
      run,
      sessions.steer,
      async (id, turn, command, instructions) => {
        try {
          return await sessions.dispatch(run, id, command, cwd, turn, instructions)
        } catch (error) {
          if (error instanceof ExecutionUnconfirmed) throw error
          throw new Error(diagnostic(error), { cause: error })
        }
      },
    )
  }

  /** @spec Recover guidance for the Leader without reactivating. */
  instructions() {
    const instructions = guidance(
      { run: this.run, id: 'main' },
      skills(this.run.role('main')),
      (this.native
        ? 'Use the model on each new invitation when spawning. Omit the model override to inherit the Leader model when unspecified. If unsupported report the blocker. For an invitation with resumeThread, first use followup_task targeting that exact Codex thread with the new invitation to rejoin (or resume_agent then send_input). If unavailable before delivery, spawn one fresh-context child instead. For other invitations spawn once. Use taskName as task_name when spawning. Send only that role its invitation to call codex_inbox. Resume only idle bindings using codex_inbox without arguments. Codex manages idle child slots. A fault blocks that member. Verify the old execution has stopped and check effects before any new assignment in a fresh activation. Never replay failed work automatically. '
        : '') +
        'Check native actions after post_message and codex_wait. Use read_members for results or fault details. ' +
        'For required work call codex_wait without arguments (45 seconds). Repeat on timeout while busy. Avoid short polling. Once advisory work is running, report it as pending and continue the conversation. Use codex_wait with seconds 0 only on a new turn or a member update to collect notices without blocking. Ending your turn stops automatic delivery to you.',
    )
    return readInstructions + '\n\n' + instructions
  }

  requestChild() {
    this.childRequested = true
    this.wake?.()
  }

  /**
   * @spec Only a live wait consumes notices. Pending actions stay visible until handled.
   * @case id=parked-resume,desc=`a subscriber wakes before the next wait`,expect=`return its binding immediately`
   * @link docs/architecture.md#codex-leader
   */
  async wait(signal: AbortSignal, seconds: number) {
    if (this.wake) throw new Error('A codex_wait call is already pending for this Playbook')
    const needsChild =
      this.childRequested && this.native?.bindings().some((m) => 'invitation' in m || m.state === 'idle')
    if (
      seconds > 0 &&
      !this.notices.length &&
      !(this.heartbeat && this.run.mainReminderDue) &&
      !needsChild &&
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
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', wake)
        this.wake = undefined
      }
    }
    signal.throwIfAborted()
    if (this.run.closed) throw new Error('Playbook exited')
    const native = this.native?.bindings().filter((m) => m.state !== 'joined') ?? []
    this.childRequested = false
    const notices = this.notices.splice(0)
    if (this.heartbeat && this.run.mainReminderDue) notices.push(this.heartbeat)
    this.heartbeat = undefined
    return { busy: this.run.busy, notices, native }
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
  'codex_wait',
  {
    description:
      'Private Codex Leader bridge. Wait for required work with no arguments (45 seconds). Returns busy, notices and native actions (start, resume, fault). Repeat on timeout while busy. Use read_members for results and diagnostics. Use seconds 0 only on a new turn or member update.',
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
boardTools(
  server,
  (ctx) => children.forward(ctx) ?? { run: active(ctx).run, id: 'main' },
  undefined,
  undefined,
  (ctx) => active(ctx).native?.bindings(),
  (ctx, includeInstructions) => {
    const seat = active(ctx)
    return {
      instructions: includeInstructions ? seat.instructions() : undefined,
      native: seat.native?.bindings(),
    }
  },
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
