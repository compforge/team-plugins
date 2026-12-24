import {
  memberClient,
  type BackendInput,
  registerAcpClients,
  installedAdapters,
  ModelPreferences,
} from '@compforge/teamwork-acp'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SubagentError, type SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import {
  resolveHarnesses,
  journal,
  Teamwork,
  type ClientFactory,
  ClientRegistry,
  type Member,
  type Playbook,
  type Seat,
} from '@compforge/teamwork'

import { DshMainClient } from './main.js'
import { acpProvider } from './acp.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    teamwork: { kind: 'teamwork'; activation: string; heartbeat?: boolean } & ContextFormed
  }
}

interface Child extends Seat {
  session: SessionId
  steer?: { input: string; resolve: (accepted: boolean) => void }
  activity: BackendInput['activity']
  pending?: ReturnType<typeof Promise.withResolvers<SubagentRunEndInfo>>
}

/**
 * @spec Bind tools before the first child prompt. Retire an unavailable binding before replacing it.
 * @why Only a rejected inbox admission can safely move the same input to a fresh child.
 * @link docs/harness.md#dsh-子-agent
 */
export function nativeSessions(ctx: Context) {
  const acp = acpProvider(ctx)
  const histories = new WeakMap<Teamwork, ReturnType<typeof journal>>()
  const leaders = new Map<Agent, Teamwork>()
  const children = new Map<SessionId, Child>()
  const settling = new WeakSet<Agent>()
  const owned = new WeakMap<Agent, Set<SessionId>>()
  function seat(agent: Agent): Seat | undefined {
    return children.get(agent.id)
  }
  function session(agent: Agent) {
    let team = leaders.get(agent)
    if (!team) {
      team = new Teamwork(
        new ClientRegistry(),
        new DshMainClient(agent, settling, (name) => leaders.get(agent)?.boards.get(name)),
        { harness: 'dsh', session: agent.id },
      )
      histories.set(team, journal('dsh', agent.id, process.env.TEAMWORK_OBSERVATION ?? 'metadata'))
      leaders.set(agent, team)
    }
    return team
  }

  const closing = new Set<Promise<void>>()
  function close(parent: Agent) {
    const team = leaders.get(parent)
    if (!team) return
    leaders.delete(parent)
    const task = team.close().finally(() => histories.get(team)?.flush())
    closing.add(task)
    void task.finally(() => closing.delete(task))
    ctx.logger.info('teamwork closed %s', parent.id)
    return task
  }

  async function open(parent: Agent, team: Teamwork, playbook: Playbook, signal: AbortSignal) {
    const harnesses = await resolveHarnesses(playbook, 'dsh', { adapters: installedAdapters })
    signal.throwIfAborted()
    if (leaders.get(parent) !== team) throw new Error('Inactive Playbook binding')
    const spawn = ctx.subagents.getProvider('spawn')
    const reusable = Boolean(ctx.get('sessionPersistence') && ctx.get('sessionQuery'))
    for (const role of playbook.roles.values()) {
      if (harnesses.get(role.id)?.backend !== 'dsh') continue
      // DSH reserves child IDs only for local Agents. External start() receives no tool bindings.
      if (!spawn?.continuable)
        throw new Error(
          playbook.name +
            '/' +
            role.id +
            ' requires a local DSH spawn provider for bound Playbook tools',
        )
      if (role.config.models && !spawn.capabilities.agentOptions)
        throw new Error(role.id + ' requires native model selection')
      if (!reusable)
        playbook.warnings.push(
          role.id +
            ' uses a fresh DSH session for each new input. Include any necessary context in follow-ups.',
        )
    }
    function bind(id: SessionId, memberId: string, activity: BackendInput['activity']) {
      children.set(id, { run, id: memberId, session: id, activity })
      const ids = owned.get(parent) ?? new Set<SessionId>()
      owned.set(parent, ids)
      ids.add(id)
    }
    async function runNative(
      { spec: { role }, metadata: { id: memberId } }: Member,
      { input, signal, activity, ready }: BackendInput,
      preferences: ModelPreferences,
      attach: (child: Child) => void,
    ) {
      signal.throwIfAborted()
      const saved = reusable && run.previousSession(memberId, 'dsh')
      if (saved) {
        const previous = SessionId(saved)
        const restoring = !children.has(previous)
        if (restoring) bind(previous, memberId, activity)
        const child = children.get(previous)!
        if (child.run !== run || child.id !== memberId)
          throw new Error('DSH session already bound to another member')
        child.activity = activity
        const pending = Promise.withResolvers<SubagentRunEndInfo>()
        child.pending = pending
        try {
          const [, result] = await Promise.all([
            ctx.subagents
              .sendMessage(parent, previous, [{ type: 'text', text: input }], { signal })
              .then(() => {
                signal.throwIfAborted()
                if (restoring)
                  run.bound(memberId, 'dsh', previous, ctx.agents.get(previous)?.model.current()?.model)
                attach(child)
                ready()
              }),
            pending.promise,
          ])
          if (result.stopReason !== 'completed')
            throw new Error(memberId + ' stopped: ' + result.stopReason)
          preferences.lastSuccessful =
            ctx.agents.get(previous)?.model.current()?.model ?? preferences.lastSuccessful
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
          run.alert(
            memberId +
              ' could not resume its DSH session. Starting a fresh child without prior private context.',
          )
        } finally {
          child.pending = undefined
        }
      }
      let model: string | undefined
      if (role.config.models) {
        const provider = parent.model.current()?.provider
        if (!provider) throw new Error(memberId + ' has no DSH model provider')
        const available = await ctx.llm.listModels(provider)
        signal.throwIfAborted()
        model = preferences.select(available.map((entry) => entry.id))
      }
      const childId = SessionId(randomUUID())
      bind(childId, memberId, activity)
      try {
        const text = run.newSessionPrompt(memberId, input)
        const activation = await ctx.subagents.startActivation({
          childId,
          parent,
          provider: 'spawn',
          agentOptions: model ? { model } : undefined,
          label: playbook.name + ' / ' + memberId,
          signal,
          prompt: [{ type: 'text', text }],
          delivery: 'caller',
          maxDepth: ctx.subagents.resolveMaxDepth(),
        })
        signal.throwIfAborted()
        const selected = ctx.agents.get(childId)?.model.current()?.model
        run.bound(memberId, 'dsh', childId, selected)
        attach(children.get(childId)!)
        ready()
        const result = await activation.result
        if (result.stopReason !== 'completed')
          throw new Error(memberId + ' stopped: ' + result.stopReason)
        preferences.lastSuccessful = selected ?? model
        return result.output
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
      } finally {
        if (
          !reusable ||
          signal.aborted ||
          run.closed ||
          run.previousSession(memberId, 'dsh') !== childId
        )
          children.delete(childId)
      }
    }
    const createClient: ClientFactory = (member, observer) => {
      const preferences = new ModelPreferences(member.spec.role.config.models)
      let current: Child | undefined
      return memberClient(observer, {
        probes: [
          {
            kind: 'health',
            async probe(signal) {
              signal.throwIfAborted()
              const agent = current && ctx.agents.get(current.session)
              if (!agent) return { status: 'Unknown', reason: 'AgentUnavailable' }
              return {
                status: 'True',
                reason: agent.status === 'running' ? 'AgentRunning' : 'AgentIdle',
              }
            },
          },
        ],
        async run(turn) {
          try {
            return await runNative(member, turn, preferences, (child) => {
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
            child.pending?.reject(new Error('Teamwork session closed'))
            ctx.subagents.interrupt(id, { kind: 'ancestor', agent: parent })
          }
        },
        async steer(input) {
          if (!current) return false
          const { promise, resolve } = Promise.withResolvers<boolean>()
          current.steer = { input, resolve }
          return promise
        },
      })
    }
    for (const role of playbook.roles.values())
      if (harnesses.get(role.id)?.backend === 'dsh') team.clients.register(role.identity, createClient)
    const run = team.open(playbook, {
      cwd: ctx.workingDirectory.get(parent.session),
      nativeModel: parent.model.current()?.model,
      harnesses,
      observe: histories.get(team)?.record,
      log(event, detail) {
        if (event.includes('failed')) ctx.logger.warn('teamwork %s %s %s', run.id, event, detail)
        else ctx.logger.info('teamwork %s %s %s', run.id, event, detail)
      },
    })
    registerAcpClients(
      team.clients,
      harnesses,
      run,
      (error) => ctx.logger.warn('teamwork ACP: %o', error),
      (turn, execute) => acp(parent, turn, execute),
    )

    ctx.logger.info('teamwork opened %s %s', playbook.name, run.id)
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
  ctx.on('agent/assistant-stream', ({ agent }) => {
    children.get(agent.id)?.activity('model')
  })
  ctx.on('tools/execute', async ({ agent, name }, next) => {
    const activity = agent && children.get(agent.id)?.activity
    activity?.('tool', name)
    try {
      return await next()
    } finally {
      activity?.('waiting')
    }
  })
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    const sessions = owned.get(agent)

    const team = leaders.get(agent)
    const heartbeats = new Set<string>()
    const messages = decision.messages.filter(({ source }) => {
      if (source.kind === 'subagent-settled') return !sessions?.has(source.senderSessionId)
      if (source.kind !== 'teamwork') return true
      const run = team && Array.from(team.boards.values()).find((b) => b.id === source.activation)
      if (!run) return false
      if (!source.heartbeat) return true
      if (heartbeats.has(run.id) || !run.mainReminderDue) return false
      heartbeats.add(run.id)
      return true
    })
    // Attach context only to the current turn's next model step. Steering could start a new turn.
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

  return { seat, session, open }
}
