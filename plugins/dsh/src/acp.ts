import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { delegationDepthOf, type SubagentResult } from '@deepseek-ai/dsh-subagent'
import { diagnostic, type BackendInput } from '@compforge/teamwork-acp'
import { ExecutionUnconfirmed } from '@compforge/teamwork'

type Job = { parent: Agent; execute: (cwd: string, signal: AbortSignal) => Promise<string> }

/**
 * @spec External roles use the ACP command for their harness. Playbook content cannot supply executable paths.
 * Each DSH activation accounts for one ACP turn. The ACP session survives DSH's
 * per-activation disposal and belongs to the Playbook until exit.
 */
export function acpProvider(ctx: Context) {
  const jobs = new Map<string, Job>()
  const provider = 'teamwork-acp'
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
        throw new Error('ACP members require a local workspace')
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

  return async function dispatch(parent: Agent, turn: BackendInput, execute: Job['execute']) {
    const label = randomUUID()
    let unconfirmed: ExecutionUnconfirmed | undefined
    jobs.set(label, {
      parent,
      async execute(cwd, active) {
        return execute(cwd, active).catch((error) => {
          if (error instanceof ExecutionUnconfirmed) unconfirmed = error
          throw error
        })
      },
    })
    try {
      const activation = await ctx.subagents.startActivation({
        provider,
        parent,
        label,
        signal: turn.signal,
        delivery: 'caller',
        prompt: [{ type: 'text', text: turn.input }],
        maxDepth: ctx.subagents.resolveMaxDepth(),
      })
      const result = await activation.result
      if (unconfirmed) throw unconfirmed
      if (result.stopReason !== 'completed') throw new Error(result.diagnostic ?? result.stopReason)
      return result.output
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
    } finally {
      jobs.delete(label)
    }
  }
}
