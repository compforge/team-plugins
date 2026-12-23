import type { Role } from '../loader/index.js'
import type { FaultReason } from '../observation/events.js'
import { Heartbeat } from './heartbeat.js'
import type { Trace } from './loop-guard.js'

/** Stable throughout the activation, including when Main temporarily covers a role. */
export interface Member {
  readonly id: string
  readonly name: string
  readonly identity: string
  readonly role: Role
}

export function identity(playbook: string, role: string, name: string) {
  return [playbook, role, name].join('/')
}

export function defineMember(playbook: string, role: Role, name: string): Member {
  const id = role.id === 'leader' ? 'main' : name === role.id ? name : role.id + '@' + name
  return Object.freeze({ id, name, role, identity: identity(playbook, role.id, name) })
}

export interface Delivery {
  id: string
  text: string
  trace?: Trace
  task?: string
  message?: string
}

/** Live coordination state persists across turns, never across activations. */
export class MemberState {
  constructor(readonly member: Member) {}
  readonly heartbeat = new Heartbeat()
  readonly queue: Delivery[] = []
  current?: { batchId: string; tasks: Set<string>; receivedAt?: string; progressAt?: string }
  covering?: Role
  trace?: Trace
  unread?: Set<string>
  fault?: { id: string; reason: FaultReason; batchId?: string }
  joinedAt?: string
  lastWakeAt?: string
  latestProgress?: string
  latestMessage?: string
  lastResult?: string
  failure?: string

  get role() {
    return this.covering ?? this.member.role
  }
  get activeTask() {
    const tasks = this.current?.tasks
    return tasks?.size === 1 ? tasks.values().next().value : undefined
  }
  get running() {
    return !!this.current
  }
  get receivedAt() {
    return this.current?.receivedAt
  }
}
