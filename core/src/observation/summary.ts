import { memberState, type BoardMember } from '../board/index.js'
import type { FaultReason, TeamEvent, Trigger } from './events.js'

type Queued = Extract<TeamEvent, { type: 'member.queued' }>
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
  triggers: Trigger[]
  source: Trigger['kind'] | 'mixed' | 'unknown'
}
const elapsed = (from: string, to: string) => Math.max(0, Date.parse(to) - Date.parse(from))

/** @spec Count one dispatch per batch. A fan-in must retain every trigger without inflating the budget.
 * @case id=fan-in,desc=`two posts in one batch`,expect=`two causes and one dispatch`
 * @link docs/observation.md
 */
export function summarize(events: TeamEvent[]) {
  const groups = new Map<string, TeamEvent[]>()
  for (const e of events) {
    const list = groups.get(e.activationId) ?? []
    list.push(e)
    groups.set(e.activationId, list)
  }
  return [...groups.values()].map((group) => {
    const activation = group.find((e) => e.type === 'team.activated')
    const definitions = new Map(activation?.roles.map((p) => [p.id, p]))
    const participants = new Map(definitions)
    const membership = new Map<string, { joinedAt: string; lastWakeAt?: string }>()
    const goals: { text?: string; createdAt: string }[] = []
    const pending = new Map<string, Queued>()
    const byId = new Map<string, Batch>()
    const questions = new Set<string>()
    const faults = new Map<string, FaultReason>()
    const bindings = new Map<string, { backend: string; session?: string }>()
    const coordination = { inputs: 0, messages: 0, followups: 0, interrupts: 0 }
    let remaining = activation?.budget,
      posts = 0,
      paused = false,
      closed: string | undefined
    for (const e of group) {
      if (e.type === 'member.bound' || e.type === 'member.received') {
        const member = membership.get(e.role) ?? { joinedAt: e.time, lastWakeAt: undefined }
        if (e.type === 'member.received') member.lastWakeAt = e.time
        membership.set(e.role, member)
      }
      switch (e.type) {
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
        case 'member.progress': {
          const b = byId.get(e.batchId)
          if (b) b.progressAt = e.time
          break
        }
        case 'member.queued':
          pending.set(e.queueId, e)
          break
        case 'member.dispatched': {
          const inputs = e.queueIds.map((id) => pending.get(id)).filter((x) => x !== undefined)
          for (const id of e.queueIds) pending.delete(id)
          const triggers = inputs.map((i) => i.trigger)
          const kinds = new Set(triggers.map((t) => t.kind))
          const source =
            inputs.length !== e.queueIds.length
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
          remaining = e.remaining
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
          break
        case 'question.raised':
          questions.add(e.questionId)
          break
        case 'question.answered':
          questions.delete(e.questionId)
          break
        case 'budget.exhausted':
          paused = true
          break
        case 'team.closed':
          closed = e.reason
          break
      }
    }
    const batches = [...byId.values()]
    const roster: BoardMember[] = []
    const roles = [...participants.values()].map((role) => {
      const jobs = batches.filter((b) => b.role === role.id)
      const queue = [...pending.values()].filter((e) => e.role === role.id)
      const fault = faults.get(role.id)
      const member = membership.get(role.id)
      if (member && role.id !== 'leader') {
        const active = jobs.findLast((b) => !b.outcome)
        roster.push({
          id: role.id,
          name: role.name ?? role.id,
          role: role.role ?? role.id,
          ...member,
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
    return {
      activationId: first.activationId,
      team: activation?.team,
      specHash: activation?.specHash,
      started: first.time,
      updated: group.at(-1)!.time,
      closed,
      paused,
      remaining,
      budget: activation?.budget,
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
