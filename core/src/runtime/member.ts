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

export interface ExecutionStatus {
  batchId: string
  phase: 'dispatched' | 'working'
  receivedAt?: string
  progressAt?: string
}

export interface MemberStatus {
  phase: 'idle' | 'queued' | 'running' | 'faulted'
  pending: number
  current?: ExecutionStatus
  fault?: { id: string; reason: FaultReason; batchId?: string }
  joinedAt?: string
  lastWakeAt?: string
  lastActiveAt?: string
  lastProgressAt?: string
  lastHeartbeatAt?: string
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

/** @spec Live snapshots and journal replay derive the same phase. A fault can outlive a turn.
 * @link docs/architecture.md#dispatch
 */
export function memberActivity(
  pending: number,
  faulted: boolean,
  execution?: Omit<ExecutionStatus, 'phase'>,
): Pick<MemberStatus, 'phase' | 'pending' | 'current'> {
  const phase = faulted ? 'faulted' : execution ? 'running' : pending ? 'queued' : 'idle'
  if (!execution) return { phase, pending }
  const { batchId, receivedAt, progressAt } = execution
  return {
    phase,
    pending,
    current: { batchId, phase: receivedAt ? 'working' : 'dispatched', receivedAt, progressAt },
  }
}
