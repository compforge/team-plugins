import type { BoardMember } from '../board/index.js'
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
  outcome?: 'delivered' | 'failed'
  steering?: 'accepted' | 'declined' | 'unknown'
  waitMs?: number
}
interface BusyInterval {
  role: string
  id: string
  started: string
  finished?: string
  fault?: FaultReason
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
    const goals: { playbook?: string; text?: string; createdAt: string }[] = []
    const byId = new Map<string, Delivery>()
    const busyIntervals: BusyInterval[] = []
    const active = new Map<string, BusyInterval>()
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
          goals.splice(e.index, 1)
          break
        case 'board.goal_added':
          goals.push({ playbook: activation?.playbook, text: e.input, createdAt: e.time })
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
        case 'member.busy': {
          if (member) busy(member, e.time)
          const interval = { role: e.role, id: e.id, started: e.time }
          busyIntervals.push(interval)
          active.set(e.role, interval)
          break
        }
        case 'member.failed':
          failures.set(e.role, (failures.get(e.role) ?? 0) + 1)
          break
        case 'member.idle':
        case 'member.faulted': {
          const interval = active.get(e.role)
          if (interval) interval.finished = e.time
          active.delete(e.role)
          if (e.type === 'member.faulted') {
            faults.set(e.role, e.reason)
            if (interval) interval.fault = e.reason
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
        busy: active.has(role.id),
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
      goals,
      posts,
      coordination: Object.values(coordination).some(Boolean) ? coordination : undefined,
      queued: deliveries.filter((d) => !d.outcome).length,
      roles,
      deliveries,
      busyIntervals,
      bySource: Object.fromEntries(
        Object.entries(Object.groupBy(deliveries, (d) => d.trigger.kind)).map(([k, v]) => [k, v.length]),
      ),
    }
  })
}
