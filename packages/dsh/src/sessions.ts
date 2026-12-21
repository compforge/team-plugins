import { resolveProfiles } from '@compforge/teamwork-acp'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import { TeamRun, type Team, type Seat } from '@compforge/teamwork'

import { codexProvider, type Binding } from './codex.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    teamwork: { kind: 'teamwork'; activation: string } & ContextFormed
  }
}

interface Child extends Seat {
  pending?: ReturnType<typeof Promise.withResolvers<SubagentRunEndInfo>>
}

/** Owns the binding between a logical Team member and a DSH child across cold resumes. */
export function nativeSessions(
  ctx: Context,
  binding: Binding,
  guidance: (seat: Seat, skills: string) => string,
) {
  const codex = codexProvider(ctx, binding)
  const leaders = new Map<Agent, TeamRun>()
  const children = new Map<SessionId, Child>()
  const settling = new WeakSet<Agent>()
  const owned = new WeakMap<Agent, Set<SessionId>>()
  function seat(agent: Agent): Seat | undefined {
    const run = leaders.get(agent)
    if (run) return { run, id: 'leader' }
    return children.get(agent.id)
  }

  function close(parent: Agent) {
    const run = leaders.get(parent)
    if (!run) return
    leaders.delete(parent)

    run.close()
    codex.close(run)
    for (const [id, child] of children) {
      if (child.run !== run) continue
      children.delete(id)
      child.pending?.reject(new Error('Team exited'))
      try {
        ctx.subagents.interrupt(id, { kind: 'ancestor', agent: parent })
      } catch (error) {
        ctx.logger.warn('teamwork interrupt %s: %o', id, error)
      }
    }
    ctx.logger.info('teamwork exit %s', run.id)
  }

  async function activate(parent: Agent, team: Team, goal: string, signal: AbortSignal) {
    const commands = await resolveProfiles(team, (id) => codex.defaultCommand(team.name, id))
    signal.throwIfAborted()
    if (seat(parent)) throw new Error('Exit the current Team before activating another')
    for (const role of team.members.values()) {
      if (commands.has(role.id)) continue
      if (role.config.model && !ctx.subagents.getProvider('spawn')?.capabilities.agentOptions)
        throw new Error(role.id + ' requires native model selection')
      if (!ctx.subagents.getProvider('spawn')?.continuable)
        throw new Error(
          `${team.name}/${role.id} requires a continuable DSH spawn provider for follow-ups and wakeups`,
        )
    }
    const sessions = new Map<string, SessionId>()
    const run: TeamRun = new TeamRun(team, goal, {
      async run(role, input, signal) {
        signal.throwIfAborted()
        const command = commands.get(role.id)
        if (command) {
          const skills = role.skills.length
            ? 'Check your own skill catalog for ' +
              role.skills.join(', ') +
              '. Report unavailable skills to the Leader.'
            : ''
          const instructions =
            guidance({ run, id: role.id }, skills) +
            '\nUse the teamwork MCP tools for collaboration. Report any denied permission or missing MCP connection.'
          return codex.dispatch(parent, run, role, command, input, instructions, signal)
        }
        let childId = sessions.get(role.id)
        if (!childId) {
          childId = SessionId(randomUUID())
          // Bind identity before spawn. DSH can assemble the first tool set during startActivation.
          children.set(childId, { run, id: role.id })
          const ids = owned.get(parent) ?? new Set<SessionId>()
          owned.set(parent, ids)
          ids.add(childId)
          try {
            const activation = await ctx.subagents.startActivation({
              childId,
              parent,
              provider: 'spawn',
              agentOptions: role.config.model ? { model: role.config.model } : undefined,
              label: team.name + ' / ' + role.id,
              signal,
              prompt: [{ type: 'text', text: input }],
              delivery: 'caller',
              maxDepth: ctx.subagents.resolveMaxDepth(),
            })
            sessions.set(role.id, childId)
            const result = await activation.result
            if (result.stopReason !== 'completed')
              throw new Error(`${role.id} stopped: ${result.stopReason}`)
            return result.output
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join('\n')
          } finally {
            if (!sessions.has(role.id)) children.delete(childId)
          }
        }
        const child = children.get(childId)!
        const pending = Promise.withResolvers<SubagentRunEndInfo>()
        child.pending = pending
        try {
          const [, result] = await Promise.all([
            ctx.subagents.sendMessage(parent, childId, [{ type: 'text', text: input }], { signal }),
            pending.promise,
          ])
          if (result.stopReason !== 'completed')
            throw new Error(`${role.id} stopped: ${result.stopReason}`)
          return (result.lastAssistantMessage ?? [])
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
        } finally {
          child.pending = undefined
        }
      },
      notify(text) {
        if (leaders.get(parent) !== run) return
        const message = createUserMessage({
          content: [{ type: 'text', text: 'Teamwork: ' + text }],
          source: { kind: 'teamwork', activation: run.id },
        })
        // DSH parks new steering when an empty initial step ends. Wake after that boundary.
        if (settling.has(parent)) {
          void parent
            .whenIdle()
            .then(() => {
              if (leaders.get(parent) === run) parent.steer(message)
            })
            .catch((error) => ctx.logger.warn('teamwork Leader wake failed: %o', error))
        } else parent.steer(message)
      },
      log(event, detail) {
        if (event.includes('failed')) ctx.logger.warn('teamwork %s %s %s', run.id, event, detail)
        else ctx.logger.info('teamwork %s %s %s', run.id, event, detail)
      },
    })
    leaders.set(parent, run)

    ctx.logger.info('teamwork activated %s %s', team.name, run.id)
    return run
  }

  ctx.on('agent/disposed', ({ agent }) => close(agent))
  ctx.on('subagent/end', (info) => children.get(info.id)?.pending?.resolve(info))
  // Cold DSH children revert to parent delivery. Only suppress our own duplicate
  // notices. An empty initial pre-step completes without spending a model call.
  ctx.on('agent/inbox/inserted', ({ agent, message: { source } }) => {
    if (
      agent.status === 'idle' &&
      source.kind === 'subagent-settled' &&
      owned.get(agent)?.has(source.senderSessionId)
    )
      settling.add(agent)
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') settling.delete(agent)
  })
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const sessions = owned.get(agent)

    const messages = decision.messages.filter(({ source }) => {
      if (source.kind === 'subagent-settled') return !sessions?.has(source.senderSessionId)
      if (source.kind === 'teamwork') return source.activation === leaders.get(agent)?.id
      return true
    })
    return { ...decision, messages }
  })
  ctx.effect(() => () => {
    for (const parent of leaders.keys()) close(parent)
  })

  return { seat, activate, close }
}
