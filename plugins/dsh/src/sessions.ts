import { resolveHarnesses, registerAcpClients } from '@compforge/teamwork-acp'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SubagentError, type SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import {
  delegationDisabled,
  BoardBinding,
  ClientRegistry,
  type Member,
  type RunInput,
  type Host,
  type Playbook,
  type Seat,
} from '@compforge/teamwork'

import { acpProvider } from './acp.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    teamwork: { kind: 'teamwork'; activation: string; heartbeat?: boolean } & ContextFormed
  }
}

interface Child extends Seat {
  steer?: { input: string; resolve: (accepted: boolean) => void }
  pending?: ReturnType<typeof Promise.withResolvers<SubagentRunEndInfo>>
}

/**
 * @spec Bind tools before the first child prompt. Retire an unavailable binding before replacing it.
 * @why Only a rejected inbox admission can safely move the same input to a fresh child.
 * @link docs/sessions.md#native-dsh-children
 */
export function nativeSessions(ctx: Context) {
  const acp = acpProvider(ctx)
  const leaders = new Map<Agent, BoardBinding>()
  const children = new Map<SessionId, Child>()
  const settling = new WeakSet<Agent>()
  const owned = new WeakMap<Agent, Set<SessionId>>()
  function seat(agent: Agent): Seat | undefined {
    const run = leaders.get(agent)
    if (run) return { run, id: 'main' }
    return children.get(agent.id)
  }

  const closing = new Set<Promise<void>>()
  function close(parent: Agent) {
    const run = leaders.get(parent)
    if (!run) return
    leaders.delete(parent)
    const task = run.close()
    closing.add(task)
    void task.finally(() => closing.delete(task))
    ctx.logger.info('teamwork exit %s', run.id)
    return task
  }

  async function activate(parent: Agent, playbook: Playbook, goal: string, signal: AbortSignal) {
    const commands = await resolveHarnesses(playbook, 'dsh')
    signal.throwIfAborted()
    if (seat(parent)) throw new Error('Exit the current Playbook before activating another')
    const spawn = ctx.subagents.getProvider('spawn')
    const reusable = Boolean(ctx.get('sessionPersistence') && ctx.get('sessionQuery'))
    for (const role of playbook.roles.values()) {
      if (delegationDisabled(playbook, role) || commands.has(role.id)) continue
      // DSH reserves child IDs only for local Agents. External start() receives no tool bindings.
      if (!spawn?.continuable)
        throw new Error(
          playbook.name +
            '/' +
            role.id +
            ' requires a local DSH spawn provider for bound Playbook tools',
        )
      if (role.config.model && !spawn.capabilities.agentOptions)
        throw new Error(role.id + ' requires native model selection')
      if (!reusable)
        playbook.warnings.push(
          role.id +
            ' uses a fresh DSH session for each batch. Include any necessary context in follow-ups.',
        )
    }
    function bind(id: SessionId, memberId: string) {
      children.set(id, { run, id: memberId })
      const ids = owned.get(parent) ?? new Set<SessionId>()
      owned.set(parent, ids)
      ids.add(id)
    }
    async function runNative(
      { spec: { role }, metadata: { id: memberId } }: Member,
      { input, signal, batchId }: RunInput,
      attach: (child: Child) => void,
    ) {
      signal.throwIfAborted()
      const saved = reusable && run.previousSession(memberId, 'dsh')
      if (saved) {
        const previous = SessionId(saved)
        const restoring = !children.has(previous)
        if (restoring) bind(previous, memberId)
        const child = children.get(previous)!
        const pending = Promise.withResolvers<SubagentRunEndInfo>()
        child.pending = pending
        try {
          const [, result] = await Promise.all([
            ctx.subagents
              .sendMessage(parent, previous, [{ type: 'text', text: input }], { signal })
              .then(() => {
                signal.throwIfAborted()
                if (restoring) run.bound(memberId, 'dsh', previous)
                attach(child)
                run.received(memberId, batchId)
              }),
            pending.promise,
          ])
          if (result.stopReason !== 'completed')
            throw new Error(memberId + ' stopped: ' + result.stopReason)
          return (result.lastAssistantMessage ?? [])
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
        } catch (error) {
          if (
            !(error instanceof SubagentError) ||
            (error.code !== 'NOT_RESUMABLE' && error.code !== 'NOT_CONTINUABLE')
          )
            throw error
          signal.throwIfAborted()
          children.delete(previous)
          run.released(memberId, previous)
          ctx.logger.warn(
            'teamwork %s %s replacing DSH session %s: %s',
            run.id,
            memberId,
            previous,
            error.code,
          )
          host.notify(
            memberId +
              ' could not resume its DSH session. Starting a fresh child without prior private context.',
          )
        } finally {
          child.pending = undefined
        }
      }
      const childId = SessionId(randomUUID())
      bind(childId, memberId)
      try {
        const text = run.newSessionPrompt(memberId, input)
        const activation = await ctx.subagents.startActivation({
          childId,
          parent,
          provider: 'spawn',
          agentOptions: role.config.model ? { model: role.config.model } : undefined,
          label: playbook.name + ' / ' + memberId,
          signal,
          prompt: [{ type: 'text', text }],
          delivery: 'caller',
          maxDepth: ctx.subagents.resolveMaxDepth(),
        })
        signal.throwIfAborted()
        run.bound(memberId, 'dsh', childId)
        attach(children.get(childId)!)
        run.received(memberId, batchId)
        const result = await activation.result
        if (result.stopReason !== 'completed')
          throw new Error(memberId + ' stopped: ' + result.stopReason)
        return result.output
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
      } finally {
        if (!reusable || run.closed || run.previousSession(memberId, 'dsh') !== childId)
          children.delete(childId)
      }
    }
    const host: Host = {
      cwd: ctx.workingDirectory.get(parent.session),
      nativeModel: parent.model.current()?.model,
      clients: new ClientRegistry((member) => {
        let current: Child | undefined
        return {
          async run(turn) {
            try {
              return await runNative(member, turn, (child) => {
                current = child
              })
            } finally {
              // No next pre-step. Decline before settling so the queue can drain.
              if (current) {
                current.steer?.resolve(false)
                current.steer = undefined
                current = undefined
              }
            }
          },
          async close() {
            for (const [id, child] of children) {
              if (child.run !== run || child.id !== member.metadata.id) continue
              children.delete(id)
              child.steer?.resolve(false)
              child.pending?.reject(new Error('Playbook exited'))
              ctx.subagents.interrupt(id, { kind: 'ancestor', agent: parent })
            }
          },
          async steer(input) {
            if (!current) return false
            const { promise, resolve } = Promise.withResolvers<boolean>()
            current.steer = { input, resolve }
            return promise
          },
        }
      }),
      notify(text, kind) {
        if (leaders.get(parent) !== run) return
        const message = createUserMessage({
          content: [{ type: 'text', text: 'Teamwork: ' + text }],
          source: { kind: 'teamwork', activation: run.id, heartbeat: kind === 'heartbeat' },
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
    }
    const run = new BoardBinding(playbook, goal, host, { harness: 'dsh', session: parent.id })
    registerAcpClients(
      host.clients,
      commands,
      run,
      (error) => ctx.logger.warn('teamwork ACP: %o', error),
      (turn, execute) => acp(parent, turn, execute),
    )
    leaders.set(parent, run)

    ctx.logger.info('teamwork activated %s %s', playbook.name, run.id)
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
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    const sessions = owned.get(agent)

    const run = leaders.get(agent)
    let heartbeat = false
    const messages = decision.messages.filter(({ source }) => {
      if (source.kind === 'subagent-settled') return !sessions?.has(source.senderSessionId)
      if (source.kind !== 'teamwork') return true
      if (!run || source.activation !== run.id) return false
      if (!source.heartbeat) return true
      if (heartbeat || !run.mainReminderDue) return false
      heartbeat = true
      return true
    })
    // Attach context only to the current batch's next model step. Steering could start a new turn.
    const child = children.get(agent.id)
    if (child) {
      const steer = child.steer
      for (const item of [steer?.input, child.run.takeReminder(child.id)])
        if (item)
          messages.push(
            createUserMessage({
              content: [{ type: 'text', text: item }],
              source: { kind: 'teamwork', activation: child.run.id },
            }),
          )
      if (steer) {
        child.steer = undefined
        steer.resolve(true)
      }
    }
    return { ...decision, messages }
  })
  ctx.effect(() => async () => {
    for (const parent of leaders.keys()) close(parent)
    await Promise.all(closing)
  })

  return { seat, activate, close }
}
