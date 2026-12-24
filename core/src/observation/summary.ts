import type { BoardMember, Goal } from '../board/index.js'
import {
  activity,
  busy,
  idle,
  silent,
  clearProbes,
  block,
  initialStatus,
  identity,
  type MemberStatus,
  type MemberCondition,
  type MemberBinding,
} from '../runtime/member.js'
import type { FaultReason, PlaybookEvent, Trigger } from './events.js'

type RecordedMember = BoardMember & { latestProgress?: string }
interface Delivery {
  role: string
  deliveryId: string
  queued: string
  trigger: Trigger
  method?: 'run' | 'steer'
  outcome?: 'delivered' | 'failed' | 'cancelled'
  steering?: 'accepted' | 'declined' | 'unknown'
  waitMs?: number
}
interface PhaseInterval {
  phase: Exclude<MemberStatus['phase'], 'idle'>
  states: {
    time: string
    silent: boolean
    ready?: MemberCondition['status']
    responsive?: MemberCondition['status']
  }[]
  role: string
  id: string
  started: string
  finished?: string
  fault?: FaultReason
}

/** @spec Keep phase transitions separate from changes to the conditions shown on each interval.
 * @case id=late-fault,desc=a running member faults,expect=only the time after the fault is faulted
 * @link docs/observation.md#阅读时间线
 */
function projectPhase(
  intervals: PhaseInterval[],
  active: Map<string, PhaseInterval>,
  e: PlaybookEvent & { role: string },
  member?: MemberStatus,
) {
  // An incomplete journal may still have the backend's start and end signals.
  const phase =
    member?.phase ??
    (e.type === 'member.busy'
      ? 'running'
      : e.type === 'member.idle'
        ? 'idle'
        : e.type === 'member.faulted'
          ? 'faulted'
          : undefined)
  if (!phase) return
  let current = active.get(e.role)
  if (current && current.phase !== phase) {
    current.finished = e.time
    if (e.type === 'member.faulted' && current.phase === 'running') current.fault = e.reason
    active.delete(e.role)
    current = undefined
  }
  if (phase === 'idle') return
  if (!current) {
    current = {
      role: e.role,
      phase,
      started: e.time,
      states: [],
      id: phase === 'running' ? e.id : 'phase/' + e.id,
    }
    if (e.type === 'member.faulted') current.fault = e.reason
    intervals.push(current)
    active.set(e.role, current)
  }
  const value = (type: string) => member?.conditions.find((c) => c.type === type)?.status
  const silent = value('Silent') === 'True'
  const ready = value('Ready')
  const responsive = value('Responsive')
  const last = current.states.at(-1)
  if (!last || silent !== last.silent || ready !== last.ready || responsive !== last.responsive)
    current.states.push({ time: e.time, silent, ready, responsive })
}

/** @spec Delivery acknowledges admission. Only backend signals delimit a busy interval.
 * @case id=busy-inbox,desc=several messages while busy,expect=independent deliveries in one interval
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
    const membership = new Map<string, MemberStatus & { latestProgress?: string }>()
    const byRole = new Map<string, { role: string; assignments: number; subscriptions: number }>()
    function stats(role: string) {
      let row = byRole.get(role)
      if (!row) {
        row = { role, assignments: 0, subscriptions: 0 }
        byRole.set(role, row)
      }
      return row
    }
    const hasMain = activation?.roles[0]?.id === 'main'
    if (hasMain) membership.set('main', initialStatus(activation.time, activation.time))
    const goals = new Map<
      string,
      Pick<Goal, 'id' | 'createdAt' | 'updatedAt'> & { playbook?: string; text?: string }
    >()
    const byId = new Map<string, Delivery>()
    const phaseIntervals: PhaseInterval[] = []
    const active = new Map<string, PhaseInterval>()
    const failures = new Map<string, number>()
    const faults = new Map<string, FaultReason>()
    const bindings = new Map<string, MemberBinding & { session?: string }>()
    const coordination = { inputs: 0, messages: 0, followups: 0, interrupts: 0 }
    let posts = 0,
      closed: string | undefined
    for (const e of group) {
      const member = 'role' in e ? membership.get(e.role) : undefined
      switch (e.type) {
        case 'board.goal_completed':
          goals.delete(e.goalId)
          break
        case 'board.goal_added':
        case 'board.goal_updated':
          goals.set(e.goalId, {
            id: e.goalId,
            playbook: activation?.playbook,
            text: e.input,
            createdAt: e.type === 'board.goal_added' ? e.time : e.createdAt,
            updatedAt: e.time,
          })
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
          membership.set(e.role, initialStatus(e.time))
          const definition = definitions.get(e.definition)
          if (e.first) participants.delete(e.definition)
          participants.set(e.role, {
            ...definition,
            id: e.role,
            name: e.name ?? e.role.slice(e.definition.length + 1),
            role: e.definition,
            watch: e.first && definition ? definition.watch : [],
          })
          break
        }
        case 'member.removed': {
          membership.delete(e.role)
          bindings.delete(e.role)
          faults.delete(e.role)
          const interval = active.get(e.role)
          if (interval) interval.finished = e.time
          active.delete(e.role)
          for (const job of byId.values())
            if (job.role === e.role && !job.outcome) job.outcome = 'cancelled'
          const participant = participants.get(e.role)
          if (participant?.watch.length) {
            const successor = [...participants.values()].find(
              (p) => p.role === participant.role && membership.has(p.id),
            )
            if (successor) successor.watch = participant.watch
            participant.watch = []
          }
          continue
        }
        case 'member.bound':
          if (member) {
            member.joinedAt ??= e.time
            clearProbes(member)
          }
          bindings.set(e.role, {
            harness: e.harness,
            harnessType: e.harnessType,
            backend: e.backend,
            session: e.session,
            model: e.model,
          })
          break
        case 'member.released':
          if (bindings.get(e.role)?.session === e.session) {
            bindings.delete(e.role)
            if (member) clearProbes(member)
          }
          break
        case 'member.busy':
          if (member) busy(member, e.time)
          break
        case 'member.failed':
          failures.set(e.role, (failures.get(e.role) ?? 0) + 1)
          break
        case 'member.idle':
        case 'member.faulted': {
          if (e.type === 'member.faulted') {
            faults.set(e.role, e.reason)
            if (member) block(member, e.reason, e.time)
          } else if (member) idle(member, e.time)
          break
        }
        case 'member.activity':
          if (member) activity(member, e.activity, e.time)
          break
        case 'member.silent':
          if (member) silent(member, e.time)
          break
        case 'member.probed':
          if (member) {
            const index = member.conditions.findIndex((c) => c.type === e.condition.type)
            if (index >= 0) member.conditions[index] = { ...e.condition }
            else member.conditions.push({ ...e.condition })
          }
          break
        case 'member.reminder':
          if (member) member.lastReminderAt = e.time
          break
        case 'member.queued': {
          const role = participants.get(e.role)?.role ?? e.role?.split('@', 1)[0] ?? 'Unknown'
          if (e.role !== 'main') {
            if (e.trigger?.kind === 'direct') stats(role).assignments++
            if (e.trigger?.kind === 'subscription') stats(role).subscriptions++
          }
          byId.set(e.deliveryId, {
            role: e.role,
            deliveryId: e.deliveryId,
            queued: e.time,
            trigger: e.trigger,
          })
          if (member) {
            member.pending++
            if (member.phase === 'idle') member.phase = 'queued'
          }
          break
        }
        case 'member.steered': {
          const d = byId.get(e.deliveryId)
          if (d) d.steering = e.outcome
          break
        }
        case 'member.delivered':
        case 'member.delivery_failed': {
          const d = byId.get(e.deliveryId)
          if (!d) break
          d.method = e.method
          d.outcome = e.type === 'member.delivered' ? 'delivered' : 'failed'
          d.waitMs = Math.max(0, Date.parse(e.time) - Date.parse(d.queued))
          if (member) {
            member.pending--
            if (!member.pending && member.phase === 'queued') member.phase = 'idle'
            if (e.type === 'member.delivered') {
              member.joinedAt ??= e.time
              member.lastDeliveryAt = e.time
            }
          }
          break
        }
        case 'board.published':
          posts++
          if (e.kind === 'progress' && member) {
            member.lastProgressAt = e.time
            member.latestProgress = e.input?.content
          }
          break
        case 'playbook.closed':
          closed = e.reason
          break
      }
      if ('role' in e && e.type.startsWith('member.')) projectPhase(phaseIntervals, active, e, member)
    }
    // Host deliveries have a separate lifecycle from delegated turns.
    const all = [...byId.values()]
    const deliveries = all.filter((b) => b.role !== 'main')
    const roster: RecordedMember[] = []
    const roles = [...participants.values()].map((role) => {
      const jobs = all.filter((b) => b.role === role.id)
      const queue = jobs.filter((d) => !d.outcome)
      const fault = faults.get(role.id)
      const member = membership.get(role.id)
      const binding = bindings.get(role.id)
      if (member) {
        roster.push({
          id: role.id,
          identity: identity(
            activation?.playbook ?? '',
            role.id === 'main' ? 'leader' : (role.role ?? role.id),
            role.name ?? role.id,
          ),
          name: role.name ?? role.id,
          role: hasMain && role.id === 'main' ? 'leader' : (role.role ?? role.id),
          ...member,
          ...(binding && {
            harness: binding.harness,
            harnessType: binding.harnessType,
            backend: binding.backend,
            model: binding.model,
          }),
        })
      }
      return {
        ...role,
        ...binding,
        fault,
        queued: queue.length,
        delivered: jobs.filter((d) => d.outcome === 'delivered').length,
        failed: failures.get(role.id) ?? 0,
        busy: active.get(role.id)?.phase === 'running',
      }
    })
    const first = group[0]!
    const updated = group.at(-1)!.time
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
      },
      closed,
      maxMembers: activation?.maxMembers,
      roster,
      goals: [...goals.values()],
      posts,
      coordination: Object.values(coordination).some(Boolean) ? coordination : undefined,
      queued: deliveries.filter((d) => !d.outcome).length,
      roles,
      deliveries,
      phaseIntervals,
      busyIntervals: phaseIntervals
        .filter((i) => i.phase === 'running')
        .map(({ id, role, started, finished, fault }) => ({ id, role, started, finished, fault })),
      bySource: Object.fromEntries(
        Object.entries(Object.groupBy(deliveries, (d) => d.trigger.kind)).map(([k, v]) => [k, v.length]),
      ),
    }
  })
}
