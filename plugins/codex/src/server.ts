// Initialize Zod before the bundled MCP SDK evaluates its schemas.
import { z } from 'zod'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { McpServer, type ServerContext } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import {
  ExecutionUnconfirmed,
  BoardBinding,
  ClientRegistry,
  MainClient,
  journal,
  listBoards,
  discover,
  guidance,
  delegationDisabled,
  Teamwork,
  type Role,
  type Playbook,
} from '@compforge/teamwork'
import {
  resolveHarnesses,
  registerAcpClients,
  leaderTools,
  LeaderBoards,
  diagnostic,
  output,
} from '@compforge/teamwork-acp'

import { CodexClient } from './client.js'
import { observeLeader } from './observe.js'

const server = new McpServer({ name: 'teamwork-leader', version: '0.20.0' })
const leaders = new Map<string, LeaderSession>()
let stopping = false

// One MCP server may see multiple conversations. Identity comes from Codex, never tool arguments.
function thread(ctx: ServerContext) {
  const id = ctx.mcpReq._meta?.threadId
  if (typeof id !== 'string' || !id) throw new Error('Teamwork requires Codex MCP threadId metadata')
  return id
}

function active(ctx: ServerContext) {
  const seat = leaders.get(thread(ctx))
  if (!seat) throw new Error('No Teamwork session for this thread. Pass cwd to a Board tool.')
  return seat
}

function skills(role: Role) {
  return role.skills.length
    ? 'Check your own skill catalog for ' + role.skills.join(', ') + '. Report unavailable skills.'
    : ''
}

const readInstructions =
  'Read the full instructions before choosing tasks or roles. If clipped, display the decoded instructions field alone in consecutive chunks from the saved result.'

class LeaderSession {
  readonly team: Teamwork
  readonly boards: LeaderBoards
  private hooks?: Promise<(() => void) | undefined>
  private notices: { playbook: string; text: string }[] = []
  private heartbeat = new Map<string, string>()
  private wake?: () => void
  private readonly history: ReturnType<typeof journal>
  constructor(
    readonly id: string,
    readonly cwd: string,
  ) {
    this.history = journal('codex', id)
    this.team = new Teamwork(
      new ClientRegistry(),
      new MainClient(({ playbook, input, heartbeat }) => {
        if (heartbeat) this.heartbeat.set(playbook, input)
        else this.notices.push({ playbook, text: input })
        this.wake?.()
      }),
      { harness: 'codex', session: id },
    )
    this.boards = new LeaderBoards(
      this.team,
      cwd,
      (pb, signal) => this.open(pb, signal),
      (run) => this.instructions(run),
    )
  }
  private async open(playbook: Playbook, signal: AbortSignal) {
    const commands = await resolveHarnesses(playbook, 'codex')
    const name = playbook.name
    signal.throwIfAborted()
    const run = this.team.open(playbook, {
      cwd: this.cwd,
      observe: this.history.record,
      log(event, detail) {
        console.error('Teamwork', name, event, detail)
      },
    })
    for (const role of playbook.roles.values()) {
      if (!delegationDisabled(playbook, role) && !commands.has(role.id))
        this.team.clients.register(
          role.identity,
          ({ metadata: { id } }) => new CodexClient({ run, id }, this.cwd),
        )
    }
    registerAcpClients(
      this.team.clients,
      commands,
      run,
      (error) => console.error('Teamwork ACP', error),
      async (turn, execute) => {
        try {
          return await execute(this.cwd, turn.signal)
        } catch (error) {
          if (error instanceof ExecutionUnconfirmed) throw error
          throw new Error(diagnostic(error), { cause: error })
        }
      },
    )

    this.hooks ??= observeLeader(this.id, run).catch((error) => {
      console.error('Teamwork hook observation unavailable', this.id, String(error))
      return undefined
    })
    await this.hooks
    console.error('Teamwork opened', name, run.id, 'ACP roles', commands.size)
    return run
  }

  private get busy() {
    return [...this.team.boards.values()].some((run) => run.busy)
  }
  /** @spec Recover guidance for the Leader without reactivating. */
  instructions(run: BoardBinding) {
    const instructions = guidance(
      { run, id: 'main' },
      skills(run.role('main')),
      'Teamwork starts or resumes members automatically. Use read_members for results or fault details. Verify prior effects before reassigning failed work. ' +
        'For required work call codex_wait without arguments (45 seconds). Repeat on timeout while busy. Avoid short polling. Once advisory work is running, report it as pending and continue the conversation. Use codex_wait with seconds 0 only on a new turn or a member update to collect notices without blocking. Ending your turn stops automatic delivery to you.',
    )
    return readInstructions + '\n\n' + instructions
  }

  /** @spec Only a live wait consumes notices. Cancellation leaves pending updates for the next wait.
   * @link docs/architecture.md#codex-leader
   */
  async wait(signal: AbortSignal, seconds: number) {
    if (this.wake) throw new Error('A codex_wait call is already pending for this Main Session')
    if (
      seconds > 0 &&
      !this.notices.length &&
      ![...this.heartbeat.keys()].some((pb) => this.team.boards.get(pb)?.mainReminderDue) &&
      this.busy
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
    if (this.team.closed) throw new Error('Session closed')

    const notices = this.notices.splice(0)
    for (const [playbook, text] of this.heartbeat)
      if (this.team.boards.get(playbook)?.mainReminderDue) notices.push({ playbook, text })
    this.heartbeat.clear()
    const multi = [...this.team.boards.values()].length > 1
    return {
      busy: this.busy,
      notices: notices.map((n) => (multi ? '[' + n.playbook + '] ' + n.text : n.text)),
    }
  }
  async close(reason: string) {
    const closing = this.team.close(reason)
    this.wake?.()
    const stop = await this.hooks
    stop?.()
    await closing
    await this.history.flush()
  }
}
const str = z.string().trim().min(1)
const cwd = str.refine(isAbsolute, 'Pass the absolute working directory of the current Codex project')

async function session(ctx: ServerContext, path?: string) {
  const id = thread(ctx)
  if (!path) return active(ctx)
  const directory = await realpath(path)
  if (!(await stat(directory)).isDirectory()) throw new Error('Expected a project directory')
  ctx.mcpReq.signal.throwIfAborted()
  if (stopping) throw new Error('Unavailable Leader session')
  const existing = leaders.get(id)
  if (existing && existing.cwd !== directory)
    throw new Error('Workspace changed during Teamwork session')
  if (existing) return existing
  const leader = new LeaderSession(id, directory)
  leaders.set(id, leader)
  return leader
}
server.registerTool(
  'playbook_list',
  {
    description:
      'List Playbooks for the absolute working directory and saved Board names for this Main thread.',
    inputSchema: z.object({ cwd }),
    annotations: { readOnlyHint: true },
  },
  async ({ cwd }, ctx) => {
    await session(ctx, cwd)
    return output({
      ...(await discover(cwd)),
      boards: listBoards('codex', thread(ctx)).map((b) => b.playbook),
    })
  },
)

server.registerTool(
  'codex_wait',
  {
    description:
      'Private Codex Leader bridge. Wait for required work with no arguments (45 seconds). Returns busy and notices. Repeat on timeout while busy. Use read_members for results and diagnostics. Use seconds 0 only on a new turn or member update.',
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ seconds: z.number().int().min(0).max(45).optional() }),
  },
  async ({ seconds }, ctx) => output(await active(ctx).wait(ctx.mcpReq.signal, seconds ?? 45)),
)

for (const tool of leaderTools) {
  server.registerTool(
    tool.name,
    {
      description:
        tool.description +
        ' Leader must pass the absolute project cwd on first use or call playbook_list first. ' +
        (tool.name === 'read_members' ? readInstructions : ''),
      inputSchema: tool.inputSchema.extend({ cwd: cwd.optional() }),
    },
    async (args: Record<string, unknown> & { cwd?: string }, ctx: ServerContext) => {
      const { cwd, ...input } = args
      const leader = await session(ctx, cwd)
      const result = await leader.boards.call(tool.name, input, ctx.mcpReq.signal)
      return output(result)
    },
  )
}
async function shutdown() {
  if (stopping) return
  stopping = true
  const pending = Array.from(leaders.values(), (seat) => seat.close('shutdown'))
  leaders.clear()
  await Promise.all(pending)
  await server.close()
}
process.stdin.once('end', shutdown)
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
await server.connect(new StdioServerTransport())
