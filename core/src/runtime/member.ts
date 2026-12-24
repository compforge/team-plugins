import type { Role } from '../loader/index.js'
import type { FaultReason } from '../observation/events.js'

export interface MemberMetadata {
  readonly id: string
  readonly name: string
  readonly identity: string
}

export interface MemberSpec {
  readonly role: Role
}

export interface MemberActivity {
  kind: 'model' | 'tool' | 'waiting' | 'other'
  name?: string
  startedAt: string
}

export interface MemberCondition {
  type: 'Ready' | 'Responsive'
  status: 'True' | 'False' | 'Unknown'
  reason: string
  lastTransitionTime: string
}

export interface MemberBinding {
  harness: string
  harnessType: string
  backend: string
  model?: string
}

export interface MemberStatus extends Partial<MemberBinding> {
  phase: 'idle' | 'queued' | 'running' | 'faulted'
  pending: number
  busySince?: string
  conditions: MemberCondition[]
  activity?: MemberActivity
  fault?: { id: string; reason: FaultReason; detectedAt: string }
  joinedAt?: string
  lastDeliveryAt?: string
  lastActivityAt?: string
  lastProgressAt?: string
  lastReminderAt?: string
}

export interface Member {
  readonly metadata: MemberMetadata
  readonly spec: MemberSpec
  readonly status: MemberStatus
}

export function identity(playbook: string, role: string, name: string) {
  return [playbook, role, name].join('/')
}

export function metadata(playbook: string, role: Role, name: string): MemberMetadata {
  const id = role.id === 'leader' ? 'main' : name === role.id ? name : role.id + '@' + name
  return Object.freeze({ id, name, identity: identity(playbook, role.id, name) })
}

// Shared by the live Controller and journal projection. Only a change in truth
// value moves the transition clock, even when the reason changes.
export function condition(
  status: MemberStatus,
  type: MemberCondition['type'],
  value: MemberCondition['status'],
  reason: string,
  time: string,
) {
  const prior = status.conditions.find((c) => c.type === type)
  if (!prior) status.conditions.push({ type, status: value, reason, lastTransitionTime: time })
  else {
    if (prior.status !== value) prior.lastTransitionTime = time
    prior.status = value
    prior.reason = reason
  }
}

export function initialStatus(time: string, joinedAt?: string): MemberStatus {
  const status: MemberStatus = { phase: 'idle', pending: 0, conditions: [], joinedAt }
  condition(status, 'Ready', 'True', 'Available', time)
  condition(status, 'Responsive', 'Unknown', 'Idle', time)
  return status
}

export function idle(status: MemberStatus, time: string) {
  status.phase = status.pending ? 'queued' : 'idle'
  delete status.busySince
  delete status.activity
  condition(status, 'Responsive', 'Unknown', 'Idle', time)
}

export function busy(status: MemberStatus, time: string) {
  status.busySince = time
  status.phase = 'running'
  condition(status, 'Responsive', 'Unknown', 'AwaitingActivity', time)
}

export function activity(status: MemberStatus, value: MemberActivity, time: string) {
  status.lastActivityAt = time
  status.activity = value
  condition(status, 'Responsive', 'True', 'BackendActivity', time)
}

export function block(status: MemberStatus, reason: FaultReason, time: string) {
  status.phase = 'faulted'
  delete status.busySince
  delete status.activity
  condition(status, 'Ready', 'False', 'ExecutionUnconfirmed', time)
  condition(status, 'Responsive', reason === 'disconnected' ? 'False' : 'Unknown', reason, time)
}
