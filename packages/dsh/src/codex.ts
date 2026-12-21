import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { delegationDepthOf, type SubagentResult } from '@deepseek-ai/dsh-subagent'
import { memberSessions, diagnostic } from '@compforge/teamwork-acp'
import type { Role, TeamRun } from '@compforge/teamwork'

export interface Binding {
  codexRoles?: string[]
  codexCommand?: string[]
}

type Job = { parent: Agent; execute: (cwd: string, signal: AbortSignal) => Promise<string> }

/**
 * @spec The profile selects external roles. Team content cannot supply executable paths.
 * Each DSH activation accounts for one ACP turn. The ACP session survives DSH's
 * per-activation disposal and belongs to the Team until exit.
 */
export function codexProvider(ctx: Context, binding: Binding) {
  const jobs = new Map<string, Job>()
  const provider = 'teamwork-codex'
  const sessions = memberSessions(binding.codexCommand ?? ['codex-acp'], (error) =>
    ctx.logger.warn('teamwork ACP shutdown: %o', error),
  )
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
              return {
                stopReason: stop.signal.aborted ? 'aborted' : 'error',
                output: [],
                diagnostic: diagnostic(error),
              }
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

  function close(run: TeamRun) {
    const task = sessions.release(run)
    closing.add(task)
    void task.finally(() => closing.delete(task))
  }
  ctx.effect(() => async () => {
    for (const run of sessions.runs()) close(run)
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
          return sessions.dispatch(run, role, cwd, input, instructions, active)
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
