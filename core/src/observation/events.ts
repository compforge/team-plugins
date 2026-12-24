import type { MemberActivity, MemberStatus, MemberBinding, MemberCondition } from '../runtime/member.js'
import type { Message } from '../board/message.js'
import { createHash } from 'node:crypto'
import type { RoleConfig, Playbook } from '../loader/index.js'

export interface MessageTrigger {
  kind: 'direct' | 'subscription'
  postId: string
  by: string
  topic?: string
}
export type Trigger =
  | MessageTrigger
  | { kind: 'heartbeat' | 'notice'; postIds: string[] }
  | { kind: 'system'; source: string; systemId: string; postIds: readonly string[]; reminder: boolean }

export interface Participant extends RoleConfig {
  id: string
  name?: string
  role?: string
  watch: string[]
}

export type FaultReason = 'disconnected' | 'stalled' | 'shutdown-failed'

export type Observation =
  | {
      type: 'playbook.activated'
      playbook: string
      specHash: string
      codexHomeId?: string
      files?: Playbook['files']
      roles: Participant[]
      maxMembers?: number
    }
  | { type: 'board.goal_completed'; role: 'main'; goalId: string }
  | { type: 'board.goal_added'; role: 'main'; goalId: string; input?: string }
  | { type: 'board.goal_updated'; role: 'main'; goalId: string; createdAt: string; input?: string }
  | { type: 'playbook.closed'; reason: string }
  | { type: 'user.input'; input?: string }
  | {
      type: 'leader.action'
      action: 'message' | 'followup' | 'interrupt'
      role: string
    }
  | {
      type: 'board.published'
      role: string
      kind: Message['kind']
      postId: string
      topic?: string
      input?: Message
      subscribers: string[]
    }
  | {
      type: 'board.read'
      role: string
      via: 'members' | 'goals' | 'read' | 'list' | 'search'
      postIds: string[]
    }
  | {
      type: 'member.removed'
      role: string
      phase: MemberStatus['phase']
      pending: number
      force: boolean
      fault?: MemberStatus['fault']
    }
  | { type: 'member.created'; role: string; name?: string; definition: string; first?: boolean }
  | ({ type: 'member.bound'; role: string; session?: string; codexHomeId?: string } & MemberBinding)
  | { type: 'member.released'; role: string; session: string }
  | { type: 'member.faulted'; role: string; faultId: string; reason: FaultReason }
  | { type: 'member.probed'; role: string; kind: string; condition: MemberCondition }
  | { type: 'member.reminder' | 'member.busy' | 'member.idle' | 'member.silent'; role: string }
  | { type: 'member.activity'; role: string; activity: MemberActivity }
  | { type: 'member.queued'; role: string; deliveryId: string; trigger: Trigger }
  | {
      type: 'member.delivered' | 'member.delivery_failed'
      role: string
      deliveryId: string
      method: 'run' | 'steer'
      detail?: string
    }
  | {
      type: 'member.steered'
      role: string
      deliveryId: string
      outcome: 'accepted' | 'declined' | 'unknown'
    }
  | { type: 'member.completed' | 'member.failed'; role: string; detail?: string }
  | {
      type: 'controller.triggered'
      source: string
      receivers: readonly string[]
      systemId: string
      postIds?: readonly string[]
    }
  | {
      type: 'controller.suppressed'
      source: string
      receivers: readonly string[]
      reason: string
      postIds?: readonly string[]
    }
  | { type: 'controller.failed'; source: string; reason: string }
  | {
      type: 'system_message.delivered' | 'system_message.expired'
      role: string
      source: string
      systemId: string
      deliveryId?: string
    }

export type PlaybookEvent = Observation & {
  time: string
  activationId: string
  id: string
}

/**
 * @spec Record only the logical path and winning layer of each effective file.
 * @why Physical roots and file contents can expose private workspace data in the journal.
 * @link docs/observation.md#事件契约
 */
export function activationEvent(playbook: Playbook, codexHomeId?: string): Observation {
  const roles = [playbook.leader, ...playbook.roles.values()]
  const definition = roles.map(({ id, description, instructions, skills, watch, config }) => ({
    id,
    description,
    instructions,
    skills,
    watch,
    config,
  }))
  const specHash = createHash('sha256')
    .update(JSON.stringify([playbook.authority, definition]))
    .update(JSON.stringify(playbook.config))
    .digest('hex')
  return {
    type: 'playbook.activated',
    codexHomeId,
    playbook: playbook.name,
    specHash,
    files: playbook.files.map(({ path, source, layer }) => ({ path, source, layer })),
    maxMembers: playbook.config.maxMembers,
    roles: roles.map(({ id, watch, config }) => ({
      id: id === 'leader' ? 'main' : id,
      watch,
      ...config,
    })),
  }
}
