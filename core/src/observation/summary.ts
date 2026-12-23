import { memberState, type BoardMember } from '../board/index.js'
import { identity } from '../board/store.js'
import type { FaultReason, Observation, PlaybookEvent, Trigger } from './events.js'

type Queued = Extract<PlaybookEvent, { type: 'member.queued' }>
type Loop = Omit<Extract<Observation, { loopId: string }>, 'type' | 'loopId'> & { id: string }
type RecordedMember = BoardMember & { latestProgress?: string }
type Membership = Omit<RecordedMember, 'id' | 'name' | 'role' | 'state' | 'identity'>

interface Batch {
  role: string
  batchId: string
  started: string
  received?: string
  progressAt?: string
  fault?: FaultReason
  finished?: string
  waitMs?: number
  pickupMs?: number
  workMs?: number
  outcome?: 'completed' | 'failed'
  triggers: (Trigger & { steeredAt?: string })[]
  source: Trigger['kind'] | 'mixed' | 'unknown'
}
const elapsed = (from: string, to: string) => Math.max(0, Date.parse(to) - Date.parse(from))

/** @spec Count one dispatch per batch. A fan-in must retain every trigger without inflating dispatch counts.
 * @case id=fan-in,desc=`two posts in one batch`,expect=`two causes and one dispatch`
 * @link docs/observation.md
 */
export function summarize(events: PlaybookEvent[]) {
  const groups = new Map<string, PlaybookEvent[]>()
  for (const e of events) {
    const list = groups.get(e.activationId) ?? []
    list.push(e)
    groups.set(e.activationId, list)
  }
  return [...groups.values()].map((group) => {
    const activation = group.find((e) => e.type === 'playbook.activated')
    const definitions = new Map(activation?.roles.map((p) => [p.id, p]))
    const participants = new Map(definitions)
    const membership = new Map<string, Membership>()
    const loops = new Map<string, Loop>()
    const covers: { role: string; reason?: string; started: string; durationMs: number }[] = []
    const byRole = new Map<
      string,
      { role: string; assignments: number; subscriptions: number; coverCount: number; coverMs: number }
    >()
    function activity(role: string) {
      let row = byRole.get(role)
      if (!row) {
        row = { role, assignments: 0, subscriptions: 0, coverCount: 0, coverMs: 0 }
        byRole.set(role, row)
      }
      return row
    }
    let mainRole = 'leader'
    function finishCover(time: string) {
      const active = covers.at(-1)
      if (mainRole === 'leader' || !active) return
      active.durationMs = elapsed(active.started, time)
      const row = activity(mainRole)
      row.coverCount++
      row.coverMs += active.durationMs
    }
    const hasMain = activation?.roles[0]?.id === 'main'
    if (hasMain) membership.set('main', { joinedAt: activation.time, lastActiveAt: activation.time })
    const goals: { text?: string; createdAt: string }[] = []
    const pending = new Map<string, Queued>()
    const byId = new Map<string, Batch>()
    const questions = new Set<string>()
    const faults = new Map<string, FaultReason>()
    const bindings = new Map<string, { backend: string; session?: string }>()
    const coordination = { inputs: 0, messages: 0, followups: 0, interrupts: 0 }
    let posts = 0,
      closed: string | undefined
    for (const e of group) {
      if (e.type === 'member.bound' || e.type === 'member.received') {
        const member = membership.get(e.role) ?? { joinedAt: e.time }
        if (e.type === 'member.received') {
          member.lastWakeAt = e.time
          member.lastActiveAt = e.time
        }
        membership.set(e.role, member)
      }
      const member = 'role' in e ? membership.get(e.role) : undefined
      if (
        member &&
        (e.type === 'member.progress' ||
          e.type === 'member.completed' ||
          e.type === 'member.failed' ||
          e.type === 'question.raised' ||
          (e.type !== 'board.read' && e.type.startsWith('board.')))
      )
        member.lastActiveAt = e.time
      switch (e.type) {
        case 'main.cover':
          finishCover(e.time)
          mainRole = e.role
          if (mainRole !== 'leader')
            covers.push({ role: e.role, reason: e.reason, started: e.time, durationMs: 0 })
          break
        case 'board.goals':
          goals.length = 0
          for (const text of e.input ?? []) goals.push({ text, createdAt: e.time })
          break
        case 'board.goal_completed':
          goals.splice(e.index, 1)
          break
        case 'board.goal_added':
          goals.push({ text: e.input, createdAt: e.time })
          break
        case 'user.input':
          coordination.inputs++
          break
        case 'leader.action':
          if (e.action === 'message') coordination.messages++
          if (e.action === 'followup') coordination.followups++
          if (e.action === 'interrupt') coordination.interrupts++
          break
        case 'member.created': {
          const definition = definitions.get(e.definition)
          if (e.first) participants.delete(e.definition)
          participants.set(e.role, {
            ...definition,
            id: e.role,
            name: e.name ?? e.role.slice(e.definition.length + 1),
            role: e.definition,
            subscribe: e.first && definition ? definition.subscribe : [],
          })
          break
        }
        case 'member.bound':
          bindings.set(e.role, { backend: e.backend, session: e.session })
          break
        case 'member.released':
          if (bindings.get(e.role)?.session === e.session) bindings.delete(e.role)
          break
        case 'member.faulted': {
          faults.set(e.role, e.reason)
          const b = e.batchId && byId.get(e.batchId)
          if (b) b.fault = e.reason
          break
        }
        case 'member.recovered':
          faults.delete(e.role)
          bindings.delete(e.role)
          break
        case 'member.heartbeat':
          if (member) member.lastHeartbeatAt = e.time
          break
        case 'member.progress': {
          const b = byId.get(e.batchId)
          if (b) b.progressAt = e.time
          break
        }
        case 'member.queued': {
          // Count each input once, including pending and steered work, regardless of batch boundaries.
          const role = participants.get(e.role)?.role ?? e.role?.split('@', 1)[0] ?? 'Unknown'
          if (e.trigger?.kind === 'assignment' || e.trigger?.kind === 'direct')
            activity(role).assignments++
          if (e.trigger?.kind === 'subscription') activity(role).subscriptions++
          pending.set(e.queueId, e)
          break
        }
        case 'member.steered':
        case 'member.dispatched': {
          const inputs = e.queueIds.map((id) => pending.get(id)).filter((x) => x !== undefined)
          for (const id of e.queueIds) pending.delete(id)
          const triggers = inputs.map((i) => i.trigger).filter(Boolean)
          if (e.type === 'member.steered') {
            // Late inputs belong to the open batch and leave its original source and latency intact.
            const batch = byId.get(e.batchId)
            if (batch)
              for (const trigger of triggers) batch.triggers.push({ ...trigger, steeredAt: e.time })
            break
          }
          const kinds = new Set(triggers.map((t) => t.kind))
          const source =
            triggers.length !== e.queueIds.length
              ? 'unknown'
              : kinds.size > 1
                ? 'mixed'
                : (triggers[0]?.kind ?? 'unknown')
          byId.set(e.batchId, {
            role: e.role,
            batchId: e.batchId,
            started: e.time,
            triggers,
            source,
            waitMs: inputs[0] && elapsed(inputs[0].time, e.time),
          })
          break
        }
        case 'member.received': {
          const b = byId.get(e.batchId)
          if (b) {
            b.received = e.time
            b.pickupMs = elapsed(b.started, e.time)
          }
          break
        }
        case 'member.completed':
        case 'member.failed': {
          const b = byId.get(e.batchId)
          if (b) {
            b.outcome = e.type === 'member.failed' ? 'failed' : 'completed'
            b.finished = e.time
            if (b.received) b.workMs = elapsed(b.received, e.time)
          }
          break
        }
        case 'board.published':
          posts++
          if (e.kind === 'progress' && member) {
            member.lastProgressAt = e.time
            const input = e.input
            if (input && typeof input === 'object' && 'text' in input && typeof input.text === 'string')
              member.latestProgress = input.text
            else delete member.latestProgress
            const batch = e.batchId && byId.get(e.batchId)
            if (batch) batch.progressAt = e.time
          }
          break
        case 'question.raised':
          questions.add(e.questionId)
          break
        case 'question.answered':
          questions.delete(e.questionId)
          break
        case 'loop.paused': {
          const { loopId, from, to, topic, postId, repetitions, depth } = e
          loops.set(loopId, { id: loopId, from, to, topic, postId, repetitions, depth })
          break
        }
        case 'loop.resumed':
        case 'loop.stopped':
          loops.delete(e.loopId)
          break
        case 'playbook.closed':
          closed = e.reason
          break
      }
    }
    const batches = [...byId.values()]
    const roster: RecordedMember[] = []
    const roles = [...participants.values()].map((role) => {
      const jobs = batches.filter((b) => b.role === role.id)
      const queue = [...pending.values()].filter((e) => e.role === role.id)
      const fault = faults.get(role.id)
      const member = membership.get(role.id)
      if (member) {
        const active = jobs.findLast((b) => !b.outcome)
        roster.push({
          id: role.id,
          identity: identity(
            activation?.playbook ?? '',
            role.id === 'main' ? 'leader' : (role.role ?? role.id),
            role.name ?? role.id,
          ),
          name: role.name ?? role.id,
          role: hasMain && role.id === 'main' ? mainRole : (role.role ?? role.id),
          joinedAt: member.joinedAt,
          lastWakeAt: member.lastWakeAt,
          lastActiveAt: member.lastActiveAt,
          lastProgressAt: member.lastProgressAt,
          lastHeartbeatAt: member.lastHeartbeatAt,
          ...(member.latestProgress !== undefined && { latestProgress: member.latestProgress }),
          state: memberState({ fault, running: !!active, receivedAt: active?.received, queue }),
        })
      }
      return {
        ...role,
        ...bindings.get(role.id),
        fault,
        queued: queue.length,
        dispatched: jobs.length,
        failed: jobs.filter((b) => b.outcome === 'failed').length,
        inFlight: jobs.filter((b) => !b.outcome).length,
      }
    })
    const first = group[0]!
    const updated = group.at(-1)!.time
    finishCover(updated)
    const activityByRole = [...byRole.values()]
    return {
      activationId: first.activationId,
      playbook: activation?.playbook,
      specHash: activation?.specHash,
      started: first.time,
      updated,
      delegation: {
        assignments: activityByRole.reduce((n, r) => n + r.assignments, 0),
        subscriptions: activityByRole.reduce((n, r) => n + r.subscriptions, 0),
        byRole: activityByRole,
        coverCount: covers.length,
        coverMs: covers.reduce((sum, c) => sum + c.durationMs, 0),
        covers,
      },
      closed,
      loops: [...loops.values()],
      maxMembers: activation?.maxMembers,
      roster,
      goals,
      posts,
      coordination: Object.values(coordination).some(Boolean) ? coordination : undefined,
      openQuestions: questions.size,
      queued: pending.size,
      roles,
      batches,
      dispatches: batches.length,
      bySource: Object.fromEntries(
        Object.entries(Object.groupBy(batches, (b) => b.source)).map(([k, v]) => [k, v.length]),
      ),
    }
  })
}
