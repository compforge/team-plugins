import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { delegationDepthOf, type SubagentResult } from '@deepseek-ai/dsh-subagent'
import {
  createAcpRuntime,
  createAgentRegistry,
  isAcpRuntimeError,
  type AcpSessionRecord,
} from 'acpx/runtime'
import type { Role, TeamRun } from '@compforge/teamwork'
import { serveMember } from './mcp.js'
import type { Seat } from './sessions.js'

export interface Binding {
  codexRoles?: string[]
  codexCommand?: string[]
}

class MissingMemberTools extends Error {}

async function connect(seat: Seat, cwd: string, command: string[]) {
  const relay = await serveMember(seat)
  const records = new Map<string, AcpSessionRecord>()
  try {
    const acp = createAcpRuntime({
      cwd,
      agentRegistry: createAgentRegistry({ overrides: { codex: command } }),
      sessionStore: {
        async load(id) {
          return records.get(id)
        },
        async save(record) {
          records.set(record.acpxRecordId, record)
        },
      },
      mcpServers: [relay.config],
      permissionMode: 'deny-all',
      nonInteractivePermissions: 'deny',
      agentProcessEnvAllow: ['CODEX_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'],
      timeoutMs: 60000,
    })
    const close = async () => {
      try {
        await acp.shutdown?.()
      } finally {
        await relay.close()
      }
    }
    try {
      const handle = await acp.ensureSession({
        sessionKey: seat.run.id + '-' + seat.id,
        agent: 'codex',
        mode: 'persistent',
      })
      return {
        close,
        async invoke(text: string, signal: AbortSignal) {
          signal.throwIfAborted()
          const turn = acp.startTurn({
            handle,
            text,
            signal,
            mode: 'prompt',
            requestId: randomUUID(),
            timeoutMs: 1800000,
          })
          let output = ''
          for await (const event of turn.events) {
            if (
              event.type === 'text_delta' &&
              event.stream !== 'thought' &&
              event.tag !== 'agent_thought_chunk'
            )
              output += event.text
          }
          const result = await turn.result
          if (result.status === 'failed') throw new Error(result.error.message)
          if (result.status !== 'completed' || (result.stopReason && result.stopReason !== 'end_turn'))
            throw new Error('Codex stopped: ' + (result.stopReason ?? result.status))
          // Some ACP adapters start MCP servers lazily during the first turn.
          if (!relay.initialized)
            throw new MissingMemberTools(
              'Codex finished without initializing the Teamwork MCP tools. Check adapter support before retrying.',
            )
          return output
        },
      }
    } catch (error) {
      await acp.shutdown?.()
      throw error
    }
  } catch (error) {
    await relay.close()
    throw error
  }
}

type Client = Awaited<ReturnType<typeof connect>>
type Job = { parent: Agent; execute: (cwd: string, signal: AbortSignal) => Promise<string> }

/**
 * @spec The profile selects external roles. Team content cannot supply executable paths.
 * Each DSH activation accounts for one ACP turn. The ACP session survives DSH's
 * per-activation disposal and belongs to the Team until exit.
 */
export function codexProvider(ctx: Context, binding: Binding) {
  const jobs = new Map<string, Job>()
  const clients = new Map<TeamRun, Map<string, { cwd: string; client: Promise<Client> }>>()
  const provider = 'teamwork-codex'
  const command = binding.codexCommand ?? ['codex-acp']
  const roles = new Set(binding.codexRoles)
  const closing = new Set<Promise<void>>()
  if (roles.size)
    ctx.subagents.registerProvider({
      name: provider,
      inheritsParentContext: false,
      capabilities: { depthLimit: true, agentOptions: false, agentPreset: false, outputSchema: false },
      async start({ label, parent, cwd, signal, maxDepth }) {
        const job = label && jobs.get(label)
        if (!job || job.parent !== parent) throw new Error('No pending Teamwork assignment')
        if (maxDepth !== undefined && delegationDepthOf(parent) >= maxDepth)
          throw new Error('Delegation depth limit reached')
        if (ctx.workingDirectory.host(parent.session))
          throw new Error('Codex requires a local workspace')
        const stop = new AbortController()
        const result: Promise<SubagentResult> = job
          .execute(cwd, AbortSignal.any([signal, stop.signal]))
          .then(
            (text) => ({ stopReason: 'completed', output: [{ type: 'text', text }] }),
            (error) => {
              const code = isAcpRuntimeError(error)
                ? error.code
                : error instanceof Error
                  ? error.name
                  : 'UNKNOWN'
              const diagnostic =
                error instanceof MissingMemberTools
                  ? error.message
                  : `Codex ACP failed (${code}). Check codexCommand, adapter login and workspace permissions.`
              return { stopReason: stop.signal.aborted ? 'aborted' : 'error', output: [], diagnostic }
            },
          )
        return {
          id: SessionId(randomUUID()),
          result,
          async dispose() {
            stop.abort()
            await result
          },
        }
      },
    })

  async function release(run: TeamRun) {
    const group = clients.get(run)
    if (!group) return
    clients.delete(run)
    await Promise.all(
      [...group.values()].map(async ({ client }) => {
        try {
          await (await client).close()
        } catch (error) {
          ctx.logger.warn('teamwork ACP shutdown %s: %o', run.id, error)
        }
      }),
    )
  }
  function close(run: TeamRun) {
    const task = release(run)
    closing.add(task)
    void task.finally(() => closing.delete(task))
  }
  ctx.effect(() => async () => {
    for (const run of clients.keys()) close(run)
    await Promise.all(closing)
  })

  return {
    matches: (team: string, role: string) => roles.has(team + '/' + role),
    close,
    async dispatch(
      parent: Agent,
      run: TeamRun,
      role: Role,
      input: string,
      instructions: string,
      signal: AbortSignal,
    ) {
      const label = randomUUID()
      jobs.set(label, {
        parent,
        async execute(cwd, active) {
          active.throwIfAborted()
          let group = clients.get(run)
          if (!group) {
            group = new Map()
            clients.set(run, group)
          }
          let session = group.get(role.id)
          const first = !session
          if (!session) {
            session = { cwd, client: connect({ id: role.id, run }, cwd, command) }
            group.set(role.id, session)
          }
          if (session.cwd !== cwd) throw new Error('Workspace changed during Codex assignment')
          const client = await session.client.catch((error) => {
            // A failed handshake never established a session. Allow explicit reassignment.
            group.delete(role.id)
            throw error
          })
          return client.invoke(first ? instructions + '\n\n' + input : input, active)
        },
      })
      try {
        const activation = await ctx.subagents.startActivation({
          provider,
          parent,
          label,
          signal,
          delivery: 'caller',
          prompt: [{ type: 'text', text: input }],
          maxDepth: ctx.subagents.resolveMaxDepth(),
        })
        const result = await activation.result
        if (result.stopReason !== 'completed') throw new Error(result.diagnostic ?? result.stopReason)
        return result.output
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
      } finally {
        jobs.delete(label)
      }
    },
  }
}
